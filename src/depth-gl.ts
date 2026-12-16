import type { Backend, DepthMode, ExternalContext, Matrix } from "./backend.js";
import { type CopySpec, copyAt, frameAt, valueAt } from "./copies.js";
import type { SpriteDrawOptions } from "./draw.js";
import type { Layer } from "./layer.js";
import { byteToLinear, linearContexts } from "./linear.js";
import type { Shader } from "./shader.js";
import type { RenderTarget } from "./target.js";
import {
  type BatchProgram,
  type BuiltLayer,
  batchProgram,
  CUSTOM_FRAG_HEADER,
  CUSTOM_VERT,
  type CustomProgram,
  EACH_FRAG_HEADER,
  EACH_FRAG_MAIN,
  EACH_VERT,
  type EachCustom,
  type EachPipeline,
  type EachProgram,
  eachProgram,
  FRAG,
  FRAG_MAIN,
  link,
  SHAPE_VERT,
  type ShapePipeline,
  UNITS,
  VERT,
  WebGL2Backend,
} from "./webgl2.js";

/**
 * The depth code `depth()` installs into a renderer on first use (ADR 0020, decision 11), so games that never call
 * it don't load any of this. Nothing here runs outside a depth block except the overrides' first line.
 */

/** "No depth of its own": the vertex stage gives such a sprite the block's `at` instead. */
const NONE = -3e38;
/** Where depth programs read each instance's depth: the batch (after `user` at 9), and per-copy sprites. */
const LOC = 10;
const EACH_LOC = 9;

/** Range units to 0 (far) to 1 (near), shared by the vertex and fragment stages so both map the same way. */
const Z = `uniform highp vec3 u_depth; // lo, 1 / (hi - lo), the block's at
highp float spryte_z(highp float d) { return clamp((d - u_depth.x) * u_depth.y, 0.0, 1.0); }
`;

/**
 * A vertex stage with depth: each instance's own (location `loc`), or the block's `at` (`loc` null, or the
 * `NONE` marker), into z. Larger is nearer, so near maps to -1 and `LEQUAL` lets later draws win ties.
 * `invariant`: programs that compute the same position must agree to the bit, or equal depths flicker (WebKit bug
 * 293683, iOS 18, where fast maths gave two programs different results).
 */
function depthVert(vs: string, loc: number | null): string {
  const out = vs
    .replace(
      "void main() {",
      `${Z}${loc === null ? "" : `layout(location=${loc}) in highp float a_depth;\n`}out highp float v_depth;
invariant gl_Position;
void main() {
  v_depth = ${loc === null ? "u_depth.z" : `a_depth < -1e37 ? u_depth.z : a_depth`};`,
    )
    .replace("gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);", "gl_Position = vec4(clip.x, -clip.y, 1.0 - 2.0 * spryte_z(v_depth), 1.0);");
  if (!out.includes("spryte_z(v_depth)")) throw new Error("spryte: depth couldn't place itself in a vertex stage");
  return out;
}

const EFFECT = "vec4 t = effect(v_color, v_uv);";

/** What a fragment stage with a `depth()` function (decision 4) gets before the user's source. */
const FRAG_DEPTH = `in highp float v_depth;
${Z}`;

/**
 * `main()` for a mode: `cut` drops pixels below half alpha and draws the rest at full alpha (what hides by depth
 * hides in colour too); `frag` writes the shader's `depth()` on every path, so no fragment is left undefined.
 */
function depthMain(main: string, cut: boolean, frag: boolean): string {
  let add = "";
  if (frag) add += "\n  gl_FragDepth = 1.0 - spryte_z(depth(v_depth, v_uv));";
  if (cut) add += "\n  if (t.a < 0.5) discard;\n  t = vec4(t.rgb / t.a, 1.0);";
  const out = main.replace(EFFECT, EFFECT + add);
  if (add && out === main) throw new Error("spryte: depth couldn't place itself in a fragment stage");
  return out;
}

/** A custom shader with a per-pixel depth: `highp float depth(highp float d, highp vec2 uv)`. */
const DEPTH_FN = /\bfloat\s+depth\s*\(/;

type Dz = { dz: WebGLUniformLocation | null };
type Variants<P> = { plain?: P & Dz; cut?: P & Dz };

/**
 * `WebGL2Backend` with depth blocks. A renderer becomes one when `depth()` first runs on it (its prototype is
 * swapped, so no state moves), and fields are set in `dInit()`: a constructor never runs.
 */
export class DepthBackend extends WebGL2Backend {
  /** The block's mode (null: none), range and `at`. */
  declare private mode: DepthMode | null;
  declare private lo: number;
  declare private hi: number;
  declare private at: number;
  /** A block is on and the destination has a depth buffer: depth programs and state are in use. */
  declare private on: boolean;
  /** The canvas has a depth buffer: the context's, or under linear blending the sRGB framebuffer's. */
  declare private dCanvas: boolean;
  /** Each pending instance's depth, `NONE` where it set none, and the buffer it uploads into. */
  declare private dd: Float32Array | undefined;
  declare private dBuf: WebGLBuffer | undefined;
  declare private dEachBuf: WebGLBuffer | undefined;
  declare private dStaging: Float32Array;
  declare private dMain: Variants<BatchProgram>;
  declare private dCustoms: Map<Shader, Variants<CustomProgram>>;
  declare private dEach: Variants<EachPipeline>;
  declare private dEachCustoms: Map<Shader, Variants<EachCustom>>;
  declare private dShape: Variants<ShapePipeline>;
  declare private dLayers: WeakSet<BuiltLayer>;
  declare private dTargets: Map<RenderTarget, WebGLRenderbuffer>;
  /** Linear mode: the sRGB framebuffer that has the depth renderbuffer `dOutRb`. */
  declare private dOut: WebGLFramebuffer | null;
  declare private dOutRb: WebGLRenderbuffer | null;

  /** @internal Set the fields; called once, right after the prototype swap. */
  dInit(): void {
    this.mode = null;
    this.lo = 0;
    this.hi = 1;
    this.at = 0;
    this.on = false;
    this.dd = undefined;
    this.dStaging = new Float32Array(0);
    this.dCanvas = this.linearOut ? linearContexts.get(this.gl) === true : this.gl.getContextAttributes?.()?.depth === true;
    this.dReset();
    if (this.lost) return;
    // The destination may predate the install: a target given depth, or linear mode's framebuffer.
    if (this.target?.depthBits) this.dAttach(this.target);
    else if (this.dCanvas && this.linearOut && !this.target) this.gl.bindFramebuffer(this.gl.FRAMEBUFFER, this.outputFramebuffer());
  }

  /** Forget every GPU object (a restored context made new ones of everything else). */
  private dReset(): void {
    this.dBuf = undefined;
    this.dEachBuf = undefined;
    this.dMain = {};
    this.dCustoms = new Map();
    this.dEach = {};
    this.dEachCustoms = new Map();
    this.dShape = {};
    this.dLayers = new WeakSet();
    this.dTargets = new Map();
    this.dOut = null;
    this.dOutRb = null;
    this.mode = null;
    this.on = false;
    this.dd?.fill(NONE);
  }

  /**
   * @internal Draw what follows in `mode` (null: no depth), with depths in `lo..hi` and `at` for what has none.
   * Programs compile before anything changes, so a custom shader that fails to compile throws and leaves the
   * renderer as it was. Throws if the destination has no depth buffer.
   */
  setDepth(mode: DepthMode | null, lo: number, hi: number, at: number): void {
    if (mode === this.mode && lo === this.lo && hi === this.hi && at === this.at) return;
    if (mode && !this.dDest())
      throw new Error(
        this.target
          ? 'spryte: depth() needs a depth buffer in this render target: createTarget(w, h, { depth: "buffer" })'
          : "spryte: depth() needs a depth buffer: createRenderer(canvas, { depth: true })",
      );
    this.flush();
    const was = [this.mode, this.lo, this.hi, this.at] as const;
    this.mode = mode;
    this.lo = lo;
    this.hi = hi;
    this.at = at;
    if (this.lost) return;
    try {
      this.dApply();
    } catch (e) {
      [this.mode, this.lo, this.hi, this.at] = was;
      throw e;
    }
  }

  /** The destination has a depth buffer: a target given one, or the canvas. */
  private dDest(): boolean {
    return this.target ? this.dTargets.has(this.target) : this.dCanvas;
  }

  /** Programs and GL state for the mode at the current destination. Without a depth buffer there, depth pauses. */
  private dApply(): void {
    const gl = this.gl;
    const was = this.on;
    this.on = this.mode !== null && this.dDest();
    let next: BatchProgram;
    try {
      next = this.shader ? this.custom(this.shader) : this.on ? this.dMainFor() : this.main;
    } catch (e) {
      this.on = was;
      gl.useProgram(this.active.program);
      throw e;
    }
    if (this.on) {
      this.dd ??= new Float32Array(this.capacity).fill(NONE);
      gl.enable(gl.DEPTH_TEST);
      gl.depthFunc(gl.LEQUAL);
      // Blending stays off where depth is written: a draw that blends and writes depth turns off Adreno's LRZ.
      if (this.mode === "blend") gl.enable(gl.BLEND);
      else gl.disable(gl.BLEND);
    } else {
      gl.disable(gl.DEPTH_TEST);
      gl.enable(gl.BLEND);
    }
    this.dMask();
    this.extras = this.shader !== null || this.on;
    this.active = next;
    gl.useProgram(next.program);
  }

  /** Depth writes for the mode (on outside blocks, so clears clear). */
  private dMask(): void {
    this.gl.depthMask(!this.on || this.mode !== "blend");
  }

  /** `lo`, `1 / (hi - lo)` and `at` into a depth program's `u_depth`. The program must be bound. */
  private dUniform(p: Dz): void {
    this.gl.uniform3f(p.dz, this.lo, 1 / (this.hi - this.lo), this.at);
  }

  private get cut(): boolean {
    return this.mode === "cutout";
  }

  /** Link a batch program with depth and point its samplers at the batch's units. Leaves it bound. */
  private dBatch(vs: string, fs: string, label?: string): BatchProgram & Dz {
    const gl = this.gl;
    const program = link(gl, vs, fs, label);
    gl.useProgram(program);
    gl.uniform1iv(
      gl.getUniformLocation(program, "u_tex"),
      Array.from({ length: UNITS }, (_, i) => i),
    );
    return { ...batchProgram(gl, program), dz: gl.getUniformLocation(program, "u_depth") };
  }

  private dMainFor(): BatchProgram & Dz {
    const cut = this.cut;
    const key = cut ? "cut" : "plain";
    this.dMain[key] ??= this.dBatch(depthVert(VERT, LOC), depthMain(FRAG, cut, false));
    return this.dMain[key];
  }

  protected override custom(shader: Shader): CustomProgram {
    if (!this.on) return super.custom(shader);
    let set = this.dCustoms.get(shader);
    if (!set) {
      set = {};
      this.dCustoms.set(shader, set);
    }
    const cut = this.cut;
    const key = cut ? "cut" : "plain";
    let p = set[key];
    if (!p) {
      const frag = DEPTH_FN.test(shader.source);
      const b = this.dBatch(
        depthVert(CUSTOM_VERT, LOC),
        `${CUSTOM_FRAG_HEADER}${frag ? FRAG_DEPTH : ""}#line 1\n${shader.source}\n${depthMain(FRAG_MAIN, cut, frag)}`,
        "custom shader",
      );
      p = { ...b, slots: this.slotsOf(b.program) };
      set[key] = p;
    }
    return p;
  }

  /** The per-copy pipeline with depth: the same vertex array and buffers, its own program. */
  private dEachFor(): EachPipeline & Dz {
    const cut = this.cut;
    const key = cut ? "cut" : "plain";
    let p = this.dEach[key];
    if (!p) {
      const gl = this.gl;
      const program = link(
        gl,
        depthVert(EACH_VERT, EACH_LOC),
        `${EACH_FRAG_HEADER}vec4 effect(vec4 color, highp vec2 uv) { return source(uv) * color; }${depthMain(EACH_FRAG_MAIN, cut, false)}`,
      );
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);
      p = { ...this.each, ...eachProgram(gl, program), dz: gl.getUniformLocation(program, "u_depth") };
      this.dEach[key] = p;
    }
    return p;
  }

  protected override eachCustom(shader: Shader): EachCustom {
    if (!this.on) return super.eachCustom(shader);
    let set = this.dEachCustoms.get(shader);
    if (!set) {
      set = {};
      this.dEachCustoms.set(shader, set);
    }
    const cut = this.cut;
    const key = cut ? "cut" : "plain";
    let p = set[key];
    if (!p) {
      const gl = this.gl;
      const frag = DEPTH_FN.test(shader.source);
      const program = link(
        gl,
        depthVert(EACH_VERT, EACH_LOC),
        `${EACH_FRAG_HEADER}${frag ? FRAG_DEPTH : ""}#line 1\n${shader.source}\n${depthMain(EACH_FRAG_MAIN, cut, frag)}`,
        "custom shader",
      );
      gl.useProgram(program);
      gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);
      p = { ...eachProgram(gl, program), slots: this.slotsOf(program), dz: gl.getUniformLocation(program, "u_depth") };
      set[key] = p;
    }
    return p;
  }

  override setShader(shader: Shader | null): void {
    super.setShader(shader);
    if (!this.on || this.lost) return;
    this.extras = true;
    if (!shader) {
      this.active = this.dMainFor();
      this.gl.useProgram(this.active.program);
    }
  }

  protected override extrasOf(o: SpriteDrawOptions): void {
    if (this.shader) super.extrasOf(o);
    const d = o.depth;
    if (d !== undefined && this.on && this.count > 0) (this.dd as Float32Array)[this.count - 1] = d;
  }

  protected override flush(): void {
    const n = this.count;
    if (this.on && n > 0 && !this.lost) {
      const gl = this.gl;
      this.dUniform(this.active as BatchProgram & Dz);
      if (!this.dBuf) {
        // Part of the batch's vertex array, which is bound whenever a batch is pending.
        this.dBuf = gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dBuf);
        gl.vertexAttribPointer(LOC, 1, gl.FLOAT, false, 0, 0);
        gl.vertexAttribDivisor(LOC, 1);
        gl.enableVertexAttribArray(LOC);
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, this.dBuf);
      // Fresh storage per batch, as the instances get (#134).
      gl.bufferData(gl.ARRAY_BUFFER, this.dd as Float32Array, gl.STREAM_DRAW, 0, n);
    }
    super.flush();
    if (n > 0) this.dd?.fill(NONE, 0, n);
  }

  protected override flushShapes(): void {
    const s = this.shapes;
    if (!this.on || !s || s.count === 0 || this.lost) {
      super.flushShapes();
      return;
    }
    this.shapePipe ??= this.shapePipeline();
    const core = this.shapePipe;
    const cut = this.cut;
    const key = cut ? "cut" : "plain";
    let p = this.dShape[key];
    if (!p) {
      const gl = this.gl;
      const program = link(gl, depthVert(SHAPE_VERT, null), depthMain(FRAG, cut, false), "shape");
      gl.useProgram(program);
      gl.uniform1iv(
        gl.getUniformLocation(program, "u_tex"),
        Array.from({ length: UNITS }, (_, i) => i),
      );
      p = { ...core, program, view: gl.getUniformLocation(program, "u_view"), w: -1, h: -1, dz: gl.getUniformLocation(program, "u_depth") };
      this.dShape[key] = p;
    }
    this.gl.useProgram(p.program);
    this.dUniform(p);
    this.shapePipe = p;
    try {
      super.flushShapes();
    } finally {
      this.shapePipe = core;
    }
  }

  /** Copy `i`'s depth: its `each.depth`, else `options.depth`, else none (the block's `at`). */
  private dCopy(c: CopySpec, i: number): number {
    const d = c.each.depth;
    return d === undefined ? (c.depth ?? NONE) : valueAt(c, d, i);
  }

  override copies(c: CopySpec): void {
    if (!this.on || this.lost || c.count <= 0) {
      super.copies(c);
      return;
    }
    // Before any state below: a pending batch flushes with its own attributes.
    this.flush();
    const gl = this.gl;
    if (c.mixed) {
      // One quad per copy in the batch, each with its depth in the batch's stream.
      const q: Matrix = [1, 0, 0, 1, 0, 0];
      for (let i = 0; i < c.count; i++) {
        const f = frameAt(c, i);
        if (f.image === this.target) throw new Error("spryte: can't draw a render target into itself");
        const color = copyAt(c, i, q, f);
        this.quad(q, f.image, f.x, f.y, f.w, f.h, color, c.flash, c.smooth);
        if (this.count > 0) (this.dd as Float32Array)[this.count - 1] = this.dCopy(c, i);
      }
      return;
    }
    const core = this.each;
    const pipe = this.dEachFor();
    const prog = (this.shader ? this.eachCustom(this.shader) : pipe) as EachProgram & Dz;
    gl.useProgram(prog.program);
    this.dUniform(prog);
    gl.bindVertexArray(core.vao);
    const d = c.each.depth;
    if (d === undefined) {
      gl.disableVertexAttribArray(EACH_LOC);
      gl.vertexAttrib1f(EACH_LOC, c.depth ?? NONE);
    } else {
      if (typeof d === "number") {
        // Uploaded with the records by the copy below: point into them.
        gl.bindBuffer(gl.ARRAY_BUFFER, core.buffers[0] as WebGLBuffer);
        gl.vertexAttribPointer(EACH_LOC, 1, gl.FLOAT, false, c.stride * 4, d * 4);
      } else {
        let data: Float32Array;
        if (d instanceof Float32Array) data = d;
        else {
          if (this.dStaging.length < c.count) this.dStaging = new Float32Array(c.count);
          data = this.dStaging;
          for (let i = 0; i < c.count; i++) data[i] = d[i] as number;
        }
        this.dEachBuf ??= gl.createBuffer();
        gl.bindBuffer(gl.ARRAY_BUFFER, this.dEachBuf);
        gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW, 0, c.count);
        gl.vertexAttribPointer(EACH_LOC, 1, gl.FLOAT, false, 0, 0);
      }
      gl.vertexAttribDivisor(EACH_LOC, 1);
      gl.enableVertexAttribArray(EACH_LOC);
    }
    this.each = pipe;
    try {
      super.copies(c);
    } finally {
      this.each = core;
      gl.bindVertexArray(core.vao);
      gl.disableVertexAttribArray(EACH_LOC);
      gl.bindVertexArray(this.vao);
    }
  }

  override replay(layer: Layer, m: Matrix): boolean {
    if (!this.on || this.lost) return super.replay(layer, m);
    let built = this.layers.get(layer);
    if (!built) {
      built = this.buildLayer(layer);
      if (!built) return false;
      this.layers.set(layer, built);
    }
    if (!this.dLayers.has(built)) this.dLayer(layer, built);
    this.flush();
    this.dUniform(this.active as BatchProgram & Dz);
    // Segments without depths read this constant.
    this.gl.vertexAttrib1f(LOC, NONE);
    return super.replay(layer, m);
  }

  /** Give a layer's segments the depths their sprites were recorded with, where any sprite had one. */
  private dLayer(layer: Layer, built: BuiltLayer): void {
    const gl = this.gl;
    const buffers: WebGLBuffer[] = [];
    let start = 0;
    for (const seg of built.segments) {
      const data = new Float32Array(seg.count);
      let any = false;
      for (let i = 0; i < seg.count; i++) {
        const d = layer.items[start + i]?.o.depth;
        data[i] = d ?? NONE;
        any ||= d !== undefined;
      }
      start += seg.count;
      if (!any) continue;
      const b = gl.createBuffer();
      buffers.push(b);
      gl.bindVertexArray(seg.vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      gl.vertexAttribPointer(LOC, 1, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(LOC, 1);
      gl.enableVertexAttribArray(LOC);
    }
    gl.bindVertexArray(this.vao);
    this.dLayers.add(built);
    if (buffers.length)
      layer.onDispose(() => {
        for (const b of buffers) gl.deleteBuffer(b);
      });
  }

  override external(run: (gl: WebGL2RenderingContext, at: ExternalContext) => void): void {
    if (!this.on || this.lost) {
      super.external(run);
      return;
    }
    // GL code from outside (lines(), draw.raw users) draws in call order, without depth.
    this.flush();
    const gl = this.gl;
    gl.disable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    try {
      super.external(run);
    } finally {
      gl.enable(gl.DEPTH_TEST);
      if (this.mode !== "blend") gl.disable(gl.BLEND);
    }
  }

  override setTarget(target: RenderTarget | null, clear: number | null, width: number, height: number): void {
    if (this.lost) {
      super.setTarget(target, clear, width, height);
      return;
    }
    if (target?.depthBits) this.dAttach(target);
    const from = this.target;
    if (from && from !== target && this.dTargets.has(from)) {
      // Leaving a target: its depth isn't needed again (the next into() starts it cleared).
      this.flush();
      this.gl.invalidateFramebuffer(this.gl.FRAMEBUFFER, [this.gl.DEPTH_ATTACHMENT]);
    }
    super.setTarget(target, clear, width, height);
    // Depth was thrown away at the end of the last pass: start cleared even when the colour is kept.
    if (target && clear === null && this.dTargets.has(target)) this.dClearDepth();
    if (this.mode) this.dApply();
  }

  /** Give a target its depth renderbuffer, cleared, on first use with depth. */
  private dAttach(target: RenderTarget): void {
    if (this.dTargets.has(target)) return;
    const store = this.targetStore(target);
    const gl = this.gl;
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(
      gl.RENDERBUFFER,
      target.depthBits === 16 ? gl.DEPTH_COMPONENT16 : gl.DEPTH_COMPONENT24,
      target.width,
      target.height,
    );
    const previous = gl.getParameter(gl.FRAMEBUFFER_BINDING) as WebGLFramebuffer | null;
    gl.bindFramebuffer(gl.FRAMEBUFFER, store.fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    this.dClearDepth();
    gl.bindFramebuffer(gl.FRAMEBUFFER, previous);
    this.dTargets.set(target, rb);
  }

  /** Clear the bound framebuffer's depth alone, whatever the scissor and depth mask. */
  private dClearDepth(): void {
    const gl = this.gl;
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    if (scissor) gl.disable(gl.SCISSOR_TEST);
    gl.depthMask(true);
    gl.clear(gl.DEPTH_BUFFER_BIT);
    this.dMask();
    if (scissor) gl.enable(gl.SCISSOR_TEST);
  }

  override disposeTarget(target: RenderTarget): void {
    super.disposeTarget(target);
    const rb = this.dTargets.get(target);
    if (rb === undefined) return;
    if (!this.lost) this.gl.deleteRenderbuffer(rb);
    this.dTargets.delete(target);
  }

  /** Clears depth with the colour, in one call, where the destination has depth: tile GPUs make it a load action. */
  protected override clearTo(clear: number): void {
    if (!this.dDest()) {
      super.clearTo(clear);
      return;
    }
    const gl = this.gl;
    const a = (clear & 0xff) / 255;
    const ch = this.linearOut ? byteToLinear : (b: number) => b / 255;
    gl.clearColor(ch(clear >>> 24) * a, ch((clear >>> 16) & 0xff) * a, ch((clear >>> 8) & 0xff) * a, a);
    gl.depthMask(true);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this.dMask();
  }

  /** Linear mode: the sRGB framebuffer gets a depth renderbuffer of its own. */
  protected override outputFramebuffer(): WebGLFramebuffer | null {
    const fbo = super.outputFramebuffer();
    if (!fbo || !this.dCanvas || fbo === this.dOut || !this.out) return fbo;
    const gl = this.gl;
    if (this.dOutRb) gl.deleteRenderbuffer(this.dOutRb);
    const rb = gl.createRenderbuffer();
    gl.bindRenderbuffer(gl.RENDERBUFFER, rb);
    gl.renderbufferStorage(gl.RENDERBUFFER, gl.DEPTH_COMPONENT24, this.out.w, this.out.h);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferRenderbuffer(gl.FRAMEBUFFER, gl.DEPTH_ATTACHMENT, gl.RENDERBUFFER, rb);
    this.dClearDepth();
    this.dOut = fbo;
    this.dOutRb = rb;
    return fbo;
  }

  override begin(clear: number | null, width: number, height: number): void {
    super.begin(clear, width, height);
    if (this.lost) return;
    // A frame that threw inside depth() left its block on.
    if (this.mode) this.setDepth(null, 0, 1, 0);
    if (clear === null && this.dCanvas) this.dClearDepth();
  }

  override end(): void {
    if (this.mode && !this.lost) this.setDepth(null, 0, 1, 0);
    this.flush();
    if (this.dCanvas && !this.target && !this.lost) {
      // Nothing reads depth after the frame: tile GPUs can skip writing it back to memory.
      const gl = this.gl;
      gl.invalidateFramebuffer(gl.FRAMEBUFFER, [this.linearOut ? gl.DEPTH_ATTACHMENT : gl.DEPTH]);
    }
    super.end();
  }

  protected override setup(): void {
    super.setup();
    // dInit hasn't run when the constructor calls this; afterwards it's a restored context.
    if (this.dLayers) this.dReset();
  }

  override dispose(): void {
    const gl = this.gl;
    if (!this.lost && this.dMain) {
      const programs = [
        ...Object.values(this.dMain),
        ...Object.values(this.dEach),
        ...Object.values(this.dShape),
        ...[...this.dCustoms.values(), ...this.dEachCustoms.values()].flatMap((v) => Object.values(v)),
      ];
      for (const p of programs) if (p) gl.deleteProgram(p.program);
      if (this.dBuf) gl.deleteBuffer(this.dBuf);
      if (this.dEachBuf) gl.deleteBuffer(this.dEachBuf);
      for (const rb of this.dTargets.values()) gl.deleteRenderbuffer(rb);
      if (this.dOutRb) gl.deleteRenderbuffer(this.dOutRb);
    }
    super.dispose();
  }
}

/**
 * The renderer behind `b` with depth installed, or null where `depth()` runs its block in call order (Canvas 2D,
 * recording a layer). Throws in shared mode: the host engine owns the depth buffer.
 */
export function withDepth(b: Backend): DepthBackend | null {
  if (!(b instanceof WebGL2Backend)) return null;
  const proto = Object.getPrototypeOf(b);
  if (proto === DepthBackend.prototype) return b as DepthBackend;
  if (proto !== WebGL2Backend.prototype)
    throw new Error("spryte: depth() isn't available in shared mode: the host engine owns the depth buffer");
  Object.setPrototypeOf(b, DepthBackend.prototype);
  const d = b as DepthBackend;
  d.dInit();
  return d;
}
