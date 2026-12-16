import {
  type Backend,
  type BlendMode,
  type ClipRect,
  type ExternalContext,
  type Matrix,
  pixel,
  type RawContext,
  type TextureSource,
} from "./backend.js";
import { type CopySpec, copyAt, frameAt, placeAt } from "./copies.js";
import type { Frame, SpriteDrawOptions } from "./draw.js";
import { type CompressedFormat, CompressedTexture } from "./ktx2.js";
import type { Layer } from "./layer.js";
import { byteToLinear, isData, isStraight, linearContexts, prelude } from "./linear.js";
import type { Shader, UniformArray, UniformValue } from "./shader.js";
import type { ShapeBuffer } from "./shapes.js";
import { ExternalTexture, RenderTarget, type TargetFormat } from "./target.js";

/** Texture units sampled per batch. 8 is guaranteed on every WebGL2 implementation's fragment stage (min 16). */
export const UNITS = 8;

/** Added to an instance's texture unit: a sprite (`SPRITE`), and one whose position is already whole pixels (`PLACED`). */
const SPRITE = 16;
const PLACED = 32;
/** A layer sprite (`draw.replay`) to round to whole pixels in the shader when the transform allows (`u_snapok`). */
const SNAP = 64;

/**
 * One instance format for quads and sprites, so both share a batch. A quad carries its finished matrix and UVs.
 * A sprite carries `draw.sprite`'s own values, and the vertex shader does the transform algebra under the
 * batch's transform (`u_linear`, `u_mt`), which saves the CPU a cos, a sin and a matrix product per sprite.
 */
export const VERT = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec4 a_0;      // quad: a, c, e, b    sprite: x, y, rotation, scaleX
layout(location=2) in vec4 a_1;      // quad: d, f, u0, v0  sprite: scaleY, originX, originY, flash
layout(location=3) in vec4 a_2;      // quad: u1, v1, flash sprite: frame x, y, w, h (pixels)
layout(location=4) in float a_flags; // texture unit, + ${SPRITE} for a sprite, + ${PLACED} when x, y are snapped pixels
layout(location=5) in vec4 a_color;  // normalised RGBA
uniform vec2 u_view;
uniform vec4 u_linear;               // the batch's transform, for sprites
uniform vec2 u_mt;
uniform float u_snapok;              // replay: 1 when the transform has no rotation or skew, so ${SNAP} sprites snap
uniform vec3 u_texinfo[${UNITS}];    // 1 / width, 1 / height (negative for targets), v at the top row, per unit
out highp vec2 v_uv;
out highp vec2 v_local;
out vec4 v_color;
out float v_flash;
flat out int v_unit;
void main() {
  v_local = a_corner;
  int flags = int(a_flags + 0.5);
  int unit = flags & 7;
  vec2 p;
  if ((flags & ${SPRITE}) == 0) {
    p = vec2(dot(a_0.xyz, vec3(a_corner, 1.0)), dot(vec3(a_0.w, a_1.xy), vec3(a_corner, 1.0)));
    v_uv = mix(a_1.zw, a_2.xy, a_corner);
    v_flash = a_2.z;
  } else {
    float cs = cos(a_0.z);
    float sn = sin(a_0.z);
    vec2 ab = vec2(cs, sn) * a_0.w;
    vec2 cd = vec2(-sn, cs) * a_1.x;
    vec2 size = a_2.zw;
    mat2 M = mat2(u_linear.xy, u_linear.zw);
    vec2 e = a_0.xy;
    if ((flags & ${PLACED}) == 0) {
      vec2 off = -a_1.yz * size;
      e = M * (ab * off.x + cd * off.y + a_0.xy) + u_mt;
      // The rule draw.sprite applies on the CPU for unrotated pixel art (Math.round == floor(x + 0.5)).
      if ((flags & ${SNAP}) != 0 && u_snapok > 0.5) e = floor(e + 0.5);
    }
    p = (M * ab) * (size.x * a_corner.x) + (M * cd) * (size.y * a_corner.y) + e;
    vec3 t = u_texinfo[unit];
    v_uv = vec2((a_2.x + a_corner.x * size.x) * t.x, t.z + (a_2.y + a_corner.y * size.y) * t.y);
    v_flash = a_1.w;
  }
  vec2 clip = p / u_view * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_color = vec4(spryte_toLinear(a_color.rgb) * a_color.a, a_color.a);
  v_unit = unit;
}`;

/** Copies of one quad that differ only in position (`draw.sprites`): 8 bytes per copy instead of 52. */
const COPY_VERT = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec2 a_pos;
uniform vec2 u_view;
uniform vec4 u_quad;    // a, b, c, d: the unit square onto the sprite
uniform vec2 u_origin;  // e, f for a copy at (0, 0)
uniform vec4 u_linear;  // the current transform's linear part, moving each copy
uniform vec4 u_uv;
uniform float u_snap;
out highp vec2 v_uv;
void main() {
  vec2 e = u_origin + mat2(u_linear.xy, u_linear.zw) * a_pos;
  // Same rule as draw.sprite() for unrotated pixel art: whole pixels (Math.round == floor(x + 0.5)).
  if (u_snap > 0.5) e = floor(e + 0.5);
  vec2 p = mat2(u_quad.xy, u_quad.zw) * a_corner + e;
  vec2 clip = p / u_view * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = mix(u_uv.xy, u_uv.zw, a_corner);
}`;

const COPY_FRAG = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
uniform sampler2D u_tex;
uniform vec4 u_color;
uniform float u_flash;
out vec4 outColor;
void main() {
  vec4 t = texture(u_tex, v_uv) * vec4(spryte_toLinear(u_color.rgb) * u_color.a, u_color.a);
  outColor = vec4(mix(t.rgb, vec3(t.a), u_flash), t.a);
}`;

/**
 * Copies with per-copy scale, rotation and colour (`draw.sprites` with `each`). The same algebra as
 * `draw.sprite`, run per vertex; absent attributes read constant defaults (scale 1, rotation 0, white).
 */
export const EACH_VERT = `#version 300 es
layout(location=0) in vec2 a_corner;
layout(location=1) in vec2 a_pos;
layout(location=2) in float a_scale;
layout(location=3) in float a_rot;
layout(location=4) in uint a_color;
layout(location=5) in vec4 a_uv;    // this copy's frame in texture space
layout(location=6) in vec2 a_size;  // this copy's frame size in pixels
layout(location=7) in float a_user; // each.user, read by custom shaders as user()
layout(location=8) in float a_user2; // each.user2, read as user2()
uniform vec2 u_view;
uniform vec4 u_linear;  // current transform, linear part
uniform vec2 u_mt;      // current transform, translation
uniform vec2 u_origin;  // anchor as a fraction of the frame size
uniform vec2 u_scale;
uniform float u_rot;
uniform vec4 u_color;   // shared tint × alpha, straight
uniform float u_snap;
out highp vec2 v_uv;
out highp vec2 v_local;
out highp float v_user;
out highp float v_user2;
out vec4 v_color;
void main() {
  v_local = a_corner;
  v_user = a_user;
  v_user2 = a_user2;
  float r = u_rot + a_rot;
  float cs = cos(r);
  float sn = sin(r);
  vec2 s = u_scale * a_scale;
  vec2 ab = vec2(cs * s.x, sn * s.x);
  vec2 cd = vec2(-sn * s.y, cs * s.y);
  vec2 offset = -u_origin * a_size;
  vec2 l = ab * offset.x + cd * offset.y + a_pos;
  mat2 M = mat2(u_linear.xy, u_linear.zw);
  vec2 e = M * l + u_mt;
  // Like sprite(): unrotated copies land on whole pixels, decided per copy.
  if (u_snap > 0.5 && r == 0.0) e = floor(e + 0.5);
  vec2 p = (M * ab) * (a_size.x * a_corner.x) + (M * cd) * (a_size.y * a_corner.y) + e;
  vec2 clip = p / u_view * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = mix(a_uv.xy, a_uv.zw, a_corner);
  vec4 each = vec4(float(a_color >> 24u), float((a_color >> 16u) & 255u), float((a_color >> 8u) & 255u), float(a_color & 255u)) / 255.0;
  vec4 c = u_color * each;
  v_color = vec4(spryte_toLinear(c.rgb) * c.a, c.a);
}`;

const EACH_FRAG = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
in vec4 v_color;
uniform sampler2D u_tex;
uniform float u_flash;
out vec4 outColor;
void main() {
  vec4 t = texture(u_tex, v_uv) * v_color;
  outColor = vec4(mix(t.rgb, vec3(t.a), u_flash), t.a);
}`;

/** The fragment stage around a custom `effect()` when it runs on per-copy sprites: one texture, flash uniform. */
export const EACH_FRAG_HEADER = `#version 300 es
precision mediump float;
in highp vec2 v_uv;
in vec4 v_color;
uniform sampler2D u_tex;
uniform float u_flash;
out vec4 outColor;
vec4 source(highp vec2 uv) { return texture(u_tex, uv); }
in highp vec2 v_local;
vec2 frameUv() { return v_local; }
in highp float v_user;
float user() { return v_user; }
in highp float v_user2;
float user2() { return v_user2; }
`;

export const EACH_FRAG_MAIN = `
void main() {
  vec4 t = effect(v_color, v_uv);
  outColor = vec4(mix(t.rgb, vec3(t.a), u_flash), t.a);
}`;

/**
 * Tessellated shapes (`polygon`, `polyline`, `roundRect`, `ring`) as indexed triangles with edge coverage.
 * Sprites drawn while shapes are pending join the same batch as textured quads, so UI that alternates panels
 * and icons stays one draw call. The fragment stage is the sprite program's.
 */
export const SHAPE_VERT = `#version 300 es
layout(location=0) in vec4 a_posuv;   // x, y, u, v
layout(location=1) in vec4 a_color;   // normalised RGBA
layout(location=2) in vec4 a_extra;   // coverage, flash, texture unit / 255 (255: none)
uniform vec2 u_view;
out highp vec2 v_uv;
out highp vec2 v_local;
out vec4 v_color;
out float v_flash;
flat out int v_unit;
void main() {
  v_local = vec2(0.0);
  vec2 clip = a_posuv.xy / u_view * 2.0 - 1.0;
  gl_Position = vec4(clip.x, -clip.y, 0.0, 1.0);
  v_uv = a_posuv.zw;
  v_color = vec4(spryte_toLinear(a_color.rgb) * a_color.a, a_color.a) * a_extra.x;
  v_flash = a_extra.y;
  v_unit = int(a_extra.z * 255.0 + 0.5);
}`;

export interface ShapePipeline extends ProgramInfo {
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  indices: WebGLBuffer;
}

/** A per-copy program: the built-in one, or a custom shader's effect compiled against it. */
export interface EachProgram extends ProgramInfo {
  at: Record<"linear" | "mt" | "origin" | "scale" | "rot" | "color" | "flash" | "snap", WebGLUniformLocation | null>;
}

export interface EachPipeline extends EachProgram {
  vao: WebGLVertexArrayObject;
  /** Position, scale, rotation, colour and frame (uv + size), user and user2 buffers (attribute locations 1–4, 5–6, 7, 8). */
  buffers: WebGLBuffer[];
}

export interface EachCustom extends EachProgram {
  slots: Map<string, Slot>;
}

/** An active uniform of a custom shader: where it is, its GLSL type and array size, and its texture unit. */
interface Slot {
  loc: WebGLUniformLocation | null;
  type: number;
  size: number;
  /** The texture unit of a `sampler2D`, -1 for anything else. */
  unit: number;
}

/**
 * The active uniforms of a just-linked custom program, which must be bound, by name (`pool`, not `pool[0]`).
 * Uniforms the compiler removed are missing, so `set()` on them does nothing. Each `sampler2D` other than
 * spryte's `u_tex` gets its own unit from `UNITS` up: units below that belong to sprite batches.
 */
function customSlots(gl: WebGL2RenderingContext, program: WebGLProgram): Map<string, Slot> {
  const slots = new Map<string, Slot>();
  const n = gl.getProgramParameter(program, gl.ACTIVE_UNIFORMS) as number;
  let unit = UNITS;
  for (let i = 0; i < n; i++) {
    const info = gl.getActiveUniform(program, i);
    if (!info) continue;
    const name = info.name.endsWith("[0]") ? info.name.slice(0, -3) : info.name;
    if (name === "u_tex") continue;
    const slot: Slot = { loc: gl.getUniformLocation(program, name), type: info.type, size: info.size, unit: -1 };
    if (info.type === gl.SAMPLER_2D) {
      const max = gl.getParameter(gl.MAX_TEXTURE_IMAGE_UNITS) as number;
      if (unit >= max)
        throw new Error(
          `spryte: custom shader texture \`${name}\` needs unit ${unit}, past this GPU's ${max} (spryte keeps ${UNITS} for sprites)`,
        );
      slot.unit = unit++;
      gl.uniform1i(slot.loc, slot.unit);
    }
    slots.set(name, slot);
  }
  return slots;
}

/**
 * The slot for `name`. A name that isn't an active uniform's, such as one element `pool[2]` (which `set()` has
 * always taken), is looked up by location once and takes its type from the array it is in.
 */
function slotFor(gl: WebGL2RenderingContext, p: { program: WebGLProgram; slots: Map<string, Slot> }, name: string): Slot {
  let slot = p.slots.get(name);
  if (slot) return slot;
  const loc = gl.getUniformLocation(p.program, name);
  const element = /^(.+)\[(\d+)\]$/.exec(name);
  const of = element ? p.slots.get(element[1] as string) : undefined;
  slot =
    of && of.unit < 0
      ? { loc, type: of.type, size: Math.max(1, of.size - Number(element?.[2])), unit: -1 }
      : { loc, type: 0, size: 1, unit: -1 };
  p.slots.set(name, slot);
  return slot;
}

/** Floats per element of a uniform array type, 0 for types `set()` doesn't take arrays for. */
function floatsPer(gl: WebGL2RenderingContext, type: number): number {
  if (type === gl.FLOAT) return 1;
  if (type === gl.FLOAT_VEC2) return 2;
  if (type === gl.FLOAT_VEC3) return 3;
  if (type === gl.FLOAT_VEC4) return 4;
  return 0;
}

const TYPE_NAMES: Record<number, string> = { 1: "float", 2: "vec2", 3: "vec3", 4: "vec4" };

/** True for the values `Shader.set` sends with `uniform{1,2,3,4}fv`: typed arrays, and any array on a uniform array. */
const isArrayValue = (slot: Slot, value: UniformValue | UniformArray): boolean =>
  value instanceof Float32Array || (typeof value !== "number" && slot.size > 1);

/**
 * Throw if `value` can't go in the uniform `name`, naming it. A name the compiler removed takes anything. Numbers
 * and tuples on plain uniforms aren't checked, as before 0.13.
 */
function checkUniform(
  gl: WebGL2RenderingContext,
  p: { program: WebGLProgram; slots: Map<string, Slot> },
  target: RenderTarget | null,
  name: string,
  value: UniformValue | UniformArray | TextureSource,
): void {
  const slot = slotFor(gl, p, name);
  if (slot.loc === null) return;
  const of = `spryte: uniform \`${name}\``;
  if (typeof value !== "number" && !Array.isArray(value) && !(value instanceof Float32Array)) {
    if (slot.unit < 0) throw new Error(`${of} isn't a sampler2D, so set() can't take a texture for it`);
    if (value === target) throw new Error(`spryte: shader texture \`${name}\` is the render target being drawn into`);
    return;
  }
  if (!isArrayValue(slot, value as UniformValue | UniformArray)) return;
  const per = floatsPer(gl, slot.type);
  if (per === 0) throw new Error(`${of} isn't a float, vec2, vec3 or vec4 (array), so set() can't take an array for it`);
  const n = (value as UniformArray).length;
  if (n === 0 || n % per !== 0 || n > per * slot.size)
    throw new Error(
      `${of} is ${TYPE_NAMES[per]}${slot.size > 1 ? `[${slot.size}]` : ""}: set() got ${n} numbers, which must be a multiple of ${per} up to ${per * slot.size}`,
    );
}

interface CopyPipeline extends ProgramInfo {
  vao: WebGLVertexArrayObject;
  buffer: WebGLBuffer;
  quad: WebGLUniformLocation | null;
  origin: WebGLUniformLocation | null;
  linear: WebGLUniformLocation | null;
  uv: WebGLUniformLocation | null;
  color: WebGLUniformLocation | null;
  flash: WebGLUniformLocation | null;
  snap: WebGLUniformLocation | null;
}

export const FRAG_BASE = `#version 300 es
precision mediump float;
// highp: mediump is fp16 on many mobile GPUs, too coarse to address texels in atlases past ~1024 px.
in highp vec2 v_uv;
in vec4 v_color;
in float v_flash;
flat in int v_unit;
uniform sampler2D u_tex[${UNITS}];
out vec4 outColor;
// A switch, not an if chain: 35% less frame time for a 16-tap effect over 8 textures (RTX 5060, D3D11), same pixels.
vec4 source(highp vec2 uv) {
  switch (v_unit) {
    ${Array.from({ length: UNITS }, (_, i) => `case ${i}: return texture(u_tex[${i}], uv);`).join("\n    ")}
  }
  return vec4(1.0);
}
in highp vec2 v_local;
vec2 frameUv() { return v_local; }
`;

export const FRAG_HEADER = `${FRAG_BASE}float user() { return 0.0; }
float user2() { return 0.0; }
`;

/** Where a custom program reads `draw.sprite`'s user and user2. Disabled unless a sprite in the batch sets them. */
const USER_LOC = 9;

/** `VERT` and `FRAG_HEADER` for a custom shader: `user()` and `user2()` read the sprite's values, 0 for everything else. */
export const CUSTOM_VERT = VERT.replace(
  "void main() {\n  v_local = a_corner;",
  `layout(location=${USER_LOC}) in vec2 a_user;
out highp vec2 v_user;
void main() {
  v_user = a_user;
  v_local = a_corner;`,
);
export const CUSTOM_FRAG_HEADER = `${FRAG_BASE}in highp vec2 v_user;
float user() { return v_user.x; }
float user2() { return v_user.y; }
`;

// Flash: push colour toward white while keeping alpha (premultiplied).
export const FRAG_MAIN = `
void main() {
  vec4 t = effect(v_color, v_uv);
  outColor = vec4(mix(t.rgb, vec3(t.a), v_flash), t.a);
}`;

export const FRAG = `${FRAG_HEADER}vec4 effect(vec4 color, highp vec2 uv) { return source(uv) * color; }${FRAG_MAIN}`;

/** Linear mode's last pass: the sRGB framebuffer onto the canvas, one full-screen quad. */
const PRESENT_VERT = `#version 300 es
layout(location=0) in vec2 a_corner;
out highp vec2 v_uv;
void main() {
  v_uv = a_corner;
  gl_Position = vec4(a_corner * 2.0 - 1.0, 0.0, 1.0);
}`;

// Sampling the sRGB texture returns linear light; the canvas wants sRGB bytes, premultiplied.
const PRESENT_FRAG = `#version 300 es
precision highp float;
in highp vec2 v_uv;
uniform sampler2D u_tex;
out vec4 outColor;
void main() {
  vec4 c = texture(u_tex, v_uv);
  vec3 rgb = c.a > 0.0 ? c.rgb / c.a : vec3(0.0);
  vec3 s = mix(rgb * 12.92, 1.055 * pow(rgb, vec3(1.0 / 2.4)) - 0.055, step(0.0031308, rgb));
  outColor = vec4(s * c.a, c.a);
}`;

/** Uniform locations of a per-copy program (`EACH_VERT` plus any fragment stage). */
export function eachProgram(gl: WebGL2RenderingContext, program: WebGLProgram): EachProgram {
  const u = (name: string) => gl.getUniformLocation(program, name);
  return {
    program,
    view: u("u_view"),
    w: -1,
    h: -1,
    at: {
      linear: u("u_linear"),
      mt: u("u_mt"),
      origin: u("u_origin"),
      scale: u("u_scale"),
      rot: u("u_rot"),
      color: u("u_color"),
      flash: u("u_flash"),
      snap: u("u_snap"),
    },
  };
}

/** A linked program and the view size last uploaded to it, so `u_view` is only sent when it changes. */
export interface ProgramInfo {
  program: WebGLProgram;
  view: WebGLUniformLocation | null;
  w: number;
  h: number;
}

/** A program on the shared instance format: `ProgramInfo` plus the uniforms sprites read. */
export interface BatchProgram extends ProgramInfo {
  linear: WebGLUniformLocation | null;
  mt: WebGLUniformLocation | null;
  snapok: WebGLUniformLocation | null;
  texinfo: WebGLUniformLocation | null;
}

/** A layer's GPU copy for one context: one static instance buffer per run of up to `UNITS` images. */
export interface BuiltLayer {
  segments: { buffer: WebGLBuffer; vao: WebGLVertexArrayObject; count: number; srcs: TextureSource[]; smooth: boolean[] }[];
}

export interface CustomProgram extends BatchProgram {
  slots: Map<string, Slot>;
}

/** Floats per instance before the 4-byte colour. */
const FLOATS = 13;
const STRIDE = FLOATS * 4 + 4;

export interface CachedTexture {
  tex: WebGLTexture;
  /** 1 / width and ±1 / height, so UV maths multiplies instead of divides. */
  iw: number;
  ih: number;
  /** v at the image's top row: 0, or 1 for render targets, which WebGL stores bottom row first (`ih` is then negative). */
  v0: number;
  /** The host engine's texture (`borrow`): spryte samples it but never uploads to or deletes it. */
  borrowed?: true;
  /** Lent with `lend`: kept until `invalidate`, where a borrowed texture is asked for again each frame. */
  lent?: true;
}

/** Sources spryte uploads itself: every `TextureSource` but a render target. */
export type ImageSource = HTMLImageElement | HTMLCanvasElement | OffscreenCanvas | ImageBitmap;

/** A texture another engine on the same context already holds for a source, to draw instead of uploading a copy. */
export interface BorrowedTexture {
  texture: WebGLTexture;
  width: number;
  height: number;
  /** Stored bottom row first (`UNPACK_FLIP_Y_WEBGL`), as Phaser stores images. */
  flipY: boolean;
}

/** Instanced, multi-texture WebGL2 sprite batcher behind the `draw` API. */
export class WebGL2Backend implements Backend {
  readonly kind = "webgl2" as const;
  readonly raw: RawContext;
  protected readonly gl: WebGL2RenderingContext;
  protected readonly capacity = 16_384;
  private readonly data = new ArrayBuffer(this.capacity * STRIDE);
  private readonly f32 = new Float32Array(this.data);
  private readonly u32 = new Uint32Array(this.data);
  /** `draw.sprite`'s user and user2 per instance of the pending batch, 0 where no sprite set them. Made on first use. */
  private userData: Float32Array | undefined;
  private userBuffer: WebGLBuffer | undefined;
  /** A sprite in the pending batch set user values, so the batch uploads them. */
  private userUsed = false;
  /** Sprites carry more than the instance (a custom shader's user values, a depth): `extrasOf` stores it. */
  protected extras = false;
  // GPU objects are recreated after a context loss, so they are not readonly.
  private instanceBuffer!: WebGLBuffer;
  private readonly textures = new Map<TextureSource, CachedTexture>();
  private white!: CachedTexture;
  /** Filtering lives in sampler objects, so one upload serves smooth and pixelated draws. */
  private nearest!: WebGLSampler;
  private linear!: WebGLSampler;
  /** Trilinear, for smooth draws of the textures in `mipped`. Others have no mip levels to sample. */
  private trilinear!: WebGLSampler;
  private mipped = new WeakSet<WebGLTexture>();
  private gpuFormats?: Map<CompressedFormat, { unorm: number; srgb: number }>;
  protected main!: BatchProgram;
  /** The program sprite batches draw with: `main`, or a custom shader's inside `withShader`. */
  protected active!: BatchProgram;
  protected shader: Shader | null = null;
  private readonly customs = new Map<Shader, CustomProgram>();
  /** Custom shaders compiled for per-copy sprites, so effects keep the instanced path. */
  private readonly eachCustoms = new Map<Shader, EachCustom>();
  protected vao!: WebGLVertexArrayObject;
  private quadBuffer!: WebGLBuffer;
  private copyPipe!: CopyPipeline;
  protected each!: EachPipeline;
  /** Made on the first shape, so apps that draw none never build them. */
  protected shapePipe: ShapePipeline | undefined;
  protected shapes: ShapeBuffer | undefined;
  private stagingScale = new Float32Array(0);
  private stagingRot = new Float32Array(0);
  private stagingUser = new Float32Array(0);
  private stagingUser2 = new Float32Array(0);
  private stagingFrame = new Float32Array(0);
  private staging = new Float32Array(0);
  protected readonly targets = new Map<RenderTarget, { fbo: WebGLFramebuffer; cached: CachedTexture }>();
  /** Where drawing goes: a render target, or null for the canvas. */
  protected target: RenderTarget | null = null;
  /** Height in pixels of the current destination, for flipping scissor rectangles. */
  protected outH = 1;
  private viewW = 1;
  /** Bumped when the context is restored, so GL objects made outside the backend (`external`) are made again. */
  private generation = 0;
  /** Frees GL objects made outside the backend, on `dispose()`. */
  private readonly releases = new Set<() => void>();
  private viewH = 1;
  /** True between webglcontextlost and webglcontextrestored: drawing is skipped. */
  protected lost = false;
  protected readonly onLost = (e: Event) => {
    // preventDefault tells the browser we will handle restoration.
    e.preventDefault();
    this.lost = true;
    this.armed = false;
  };
  protected readonly onRestored = () => {
    // Every GPU object died with the context. Sources are still in memory, so textures re-upload lazily.
    // Render targets come back blank. Custom shaders recompile on next use.
    const shader = this.shader;
    this.customs.clear();
    this.eachCustoms.clear();
    this.layers = new WeakMap();
    this.textures.clear();
    this.targets.clear();
    this.out = undefined;
    this.present = undefined;
    this.target = null;
    this.lastSrc = null;
    this.last = undefined;
    this.count = 0;
    this.unitCount = 0;
    this.sprites = false;
    this.armed = false;
    this.setup();
    this.generation++;
    this.releases.clear();
    this.lost = false;
    if (shader) this.setShader(shader);
  };
  private readonly units: (WebGLTexture | null)[] = new Array(UNITS).fill(null);
  private readonly unitSmooth: boolean[] = new Array(UNITS).fill(false);
  private unitCount = 0;
  private lastUnit = 0;
  private lastSmooth = false;
  private lastSrc: TextureSource | null = null;
  private last: CachedTexture | undefined;
  protected count = 0;

  /**
   * Remember `t` as the texture for `src`, the one-entry cache behind the fast path. An image still loading gets
   * the white placeholder from `texture()`; that pairing is never remembered, or the image would keep drawing
   * as a white box after it loads (until something else reset the cache).
   */
  private remember(src: TextureSource | null, t: CachedTexture): void {
    this.lastSrc = t === this.white && src !== null ? null : src;
    this.last = t;
  }
  /** True when the pending batch holds sprites, which read the batch's transform `bm` and `unitInfo`. */
  private sprites = false;
  private readonly bm: Matrix = [1, 0, 0, 1, 0, 0];
  private readonly unitInfo: (CachedTexture | undefined)[] = new Array(UNITS).fill(undefined);
  /** The source each unit was assigned for, so a sprite can find its unit without the texture lookup. */
  private readonly unitSrc: (TextureSource | null)[] = new Array(UNITS).fill(null);
  /**
   * True while a sprite batch is open under the transform version `bver`, with no shapes pending: the next sprite
   * under that version only needs its unit found. Everything that ends or changes the batch clears it.
   */
  private armed = false;
  private bver = -1;
  private readonly texInfo = new Float32Array(UNITS * 3);
  private readonly fallback: Matrix = [1, 0, 0, 1, 0, 0];
  private blend: BlendMode | "mask" = "normal";
  private submitted = 0;

  /** Draw calls this frame, counting the batch still pending (read before `end()` flushes it). */
  get drawCalls(): number {
    return this.submitted + (this.count > 0 || (this.shapes?.count ?? 0) > 0 ? 1 : 0);
  }

  /** `mipmaps`: build mip levels for every image uploaded, so smooth sprites drawn smaller than their source don't shimmer. */
  constructor(
    gl: WebGL2RenderingContext,
    private readonly mipmaps = false,
  ) {
    this.gl = gl;
    this.raw = { kind: "webgl2", gl };
    this.setup();
    gl.canvas.addEventListener("webglcontextlost", this.onLost);
    gl.canvas.addEventListener("webglcontextrestored", this.onRestored);
  }

  /**
   * Rendering to half floats needs an extension in WebGL2. `getExtension` also turns it on, and a restored context
   * starts with it off again, so this asks each time a target is made rather than caching.
   */
  supportsTarget(format: TargetFormat): boolean {
    if (format === "rgba8") return true;
    const gl = this.gl;
    return !!(gl.getExtension("EXT_color_buffer_float") ?? gl.getExtension("EXT_color_buffer_half_float"));
  }

  /** True while the GPU context is lost (e.g. a mobile tab was backgrounded or the driver reset). */
  get contextLost(): boolean {
    return this.lost;
  }

  /** Create program, buffers and the white texture. Runs at start and after a context restore. */
  protected setup(): void {
    const gl = this.gl;
    this.outH = gl.drawingBufferHeight;
    const program = link(gl, VERT, FRAG);
    this.userBuffer = undefined;
    this.main = batchProgram(gl, program);
    this.active = this.main;
    this.shader = null;
    gl.useProgram(program);
    gl.uniform1iv(
      gl.getUniformLocation(program, "u_tex"),
      Array.from({ length: UNITS }, (_, i) => i),
    );

    this.vao = gl.createVertexArray();
    gl.bindVertexArray(this.vao);
    const quad = gl.createBuffer();
    this.quadBuffer = quad;
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);

    const instances = gl.createBuffer();
    if (!instances) throw new Error("WebGL2: could not create instance buffer");
    this.instanceBuffer = instances;
    gl.bindBuffer(gl.ARRAY_BUFFER, instances);
    gl.bufferData(gl.ARRAY_BUFFER, this.data.byteLength, gl.DYNAMIC_DRAW);
    const attr = (loc: number, size: number, type: number, normalise: boolean, offset: number) => {
      gl.enableVertexAttribArray(loc);
      gl.vertexAttribPointer(loc, size, type, normalise, STRIDE, offset);
      gl.vertexAttribDivisor(loc, 1);
    };
    attr(1, 4, gl.FLOAT, false, 0);
    attr(2, 4, gl.FLOAT, false, 16);
    attr(3, 4, gl.FLOAT, false, 32);
    attr(4, 1, gl.FLOAT, false, 48);
    attr(5, 4, gl.UNSIGNED_BYTE, true, 52);

    gl.enable(gl.BLEND);
    this.applyBlend();
    const opaque = new Uint8Array([255, 255, 255, 255]);
    const whiteTex = gl.createTexture();
    if (!whiteTex) throw new Error("WebGL2: could not create texture");
    gl.bindTexture(gl.TEXTURE_2D, whiteTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, opaque);
    this.white = { tex: whiteTex, iw: 1, ih: 1, v0: 0 };
    this.wrap();
    this.nearest = sampler(gl, gl.NEAREST);
    this.linear = sampler(gl, gl.LINEAR);
    this.trilinear = sampler(gl, gl.LINEAR_MIPMAP_LINEAR, gl.LINEAR);
    this.mipped = new WeakSet();
    this.copyPipe = this.copyPipeline(quad);
    this.each = this.eachPipeline(quad);
    this.shapePipe = undefined;
    gl.useProgram(program);
    gl.bindVertexArray(this.vao);
  }

  begin(clear: number | null, width: number, height: number): void {
    if (this.lost) return;
    // A frame that threw before end() left its batch pending. Drop it before anything below can flush it,
    // or it would be drawn on top of this frame (with texture units that may no longer be bound).
    this.count = 0;
    this.unitCount = 0;
    this.sprites = false;
    this.armed = false;
    if (this.shapes) {
      this.shapes.count = 0;
      this.shapes.icount = 0;
    }
    this.target = null;
    this.clip = null;
    this.bindOutput();
    if (this.active !== this.main) this.setShader(null);
    this.viewW = width;
    this.viewH = height;
    if (clear !== null) this.clearTo(clear);
    this.submitted = 0;
  }

  /** Clear the bound destination. The canvas is premultiplied, so a see-through clear colour is premultiplied too. */
  protected clearTo(clear: number): void {
    const gl = this.gl;
    const a = (clear & 0xff) / 255;
    const ch = this.linearOut ? byteToLinear : (b: number) => b / 255;
    gl.clearColor(ch(clear >>> 24) * a, ch((clear >>> 16) & 0xff) * a, ch((clear >>> 8) & 0xff) * a, a);
    gl.clear(gl.COLOR_BUFFER_BIT);
  }

  /** True under `blendSpace: "linear"`: drawing goes to an sRGB framebuffer and `end()` copies it to the canvas. */
  protected get linearOut(): boolean {
    return linearContexts.has(this.gl);
  }

  /** The sRGB framebuffer linear mode draws into, sized to the canvas, and the program that copies it out. */
  protected out: { fbo: WebGLFramebuffer; tex: WebGLTexture; w: number; h: number } | undefined;
  private present: { program: WebGLProgram; vao: WebGLVertexArrayObject } | undefined;

  /** The frame's destination: the canvas, or in linear mode the sRGB framebuffer. Shared mode draws into the host's. */
  protected outputFramebuffer(): WebGLFramebuffer | null {
    if (!this.linearOut) return null;
    const gl = this.gl;
    const w = gl.drawingBufferWidth;
    const h = gl.drawingBufferHeight;
    if (this.out && this.out.w === w && this.out.h === h) return this.out.fbo;
    if (this.out) {
      gl.deleteFramebuffer(this.out.fbo);
      gl.deleteTexture(this.out.tex);
    }
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error("WebGL2: could not create the linear-light framebuffer");
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.SRGB8_ALPHA8, w, h);
    this.wrap();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    this.out = { fbo, tex, w, h };
    // Not left on unit 0: the frame draws into this texture, and sampling it meanwhile is a feedback loop (#118).
    gl.bindTexture(gl.TEXTURE_2D, this.white.tex);
    // Unit 0 no longer holds what the batch bound there; drop the batch's record of it.
    this.units[0] = null;
    this.lastSrc = null;
    return fbo;
  }

  /** Linear mode: copy the sRGB framebuffer to the canvas, encoding linear light back to sRGB bytes. */
  private presentOut(): void {
    const gl = this.gl;
    const out = this.out;
    if (!out) return;
    if (!this.present) {
      const program = link(gl, PRESENT_VERT, PRESENT_FRAG, "spryte linear-light present");
      const vao = gl.createVertexArray();
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      this.present = { program, vao };
    }
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.viewport(0, 0, out.w, out.h);
    gl.disable(gl.BLEND);
    gl.useProgram(this.present.program);
    gl.bindVertexArray(this.present.vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, out.tex);
    gl.bindSampler(0, this.nearest);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    // The next frame draws into out.tex again: it can't stay bound (#118).
    gl.bindTexture(gl.TEXTURE_2D, this.white.tex);
    gl.enable(gl.BLEND);
    gl.useProgram(this.active.program);
    gl.bindVertexArray(this.vao);
    this.units[0] = null;
    this.lastSrc = null;
  }

  /** Bind the frame's destination with the viewport sized to it. */
  protected bindOutput(): void {
    const gl = this.gl;
    gl.bindFramebuffer(gl.FRAMEBUFFER, this.outputFramebuffer());
    gl.viewport(0, 0, gl.drawingBufferWidth, gl.drawingBufferHeight);
    this.outH = gl.drawingBufferHeight;
  }

  quad(
    m: Matrix,
    src: TextureSource | null,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    color: number,
    flash: number,
    smooth: boolean,
  ): void {
    if (this.lost) return;
    // Custom effects run in the sprite program, and a depth's in its own stream, so they end a mixed shape batch.
    if (this.extras && this.shapes && this.shapes.count > 0) this.flushShapes();
    // Fast path: consecutive draws from the same source skip the texture lookup.
    if (src !== null && src === this.target) throw new Error("spryte: can't draw a render target into itself");
    const t = src === null ? this.white : src === this.lastSrc && this.last ? this.last : this.texture(src);
    const sameAsLast = t === this.last;
    this.remember(src, t);
    if (this.count === this.capacity) this.flush();
    const unit = this.unitFor(t, smooth, sameAsLast, src);
    const shapes = this.shapes;
    if (shapes && shapes.count > 0 && !this.extras) {
      // Shapes pending: join their batch instead of breaking it.
      shapes.sprite(
        m,
        sx * t.iw,
        t.v0 + sy * t.ih,
        (sx + sw) * t.iw,
        t.v0 + (sy + sh) * t.ih,
        color === 0xffffffff ? color : bytes(color),
        flash,
        unit,
      );
      return;
    }
    const f = this.count * (STRIDE / 4);
    const { f32 } = this;
    f32[f] = m[0];
    f32[f + 1] = m[2];
    f32[f + 2] = m[4];
    f32[f + 3] = m[1];
    f32[f + 4] = m[3];
    f32[f + 5] = m[5];
    f32[f + 6] = sx * t.iw;
    f32[f + 7] = t.v0 + sy * t.ih;
    f32[f + 8] = (sx + sw) * t.iw;
    f32[f + 9] = t.v0 + (sy + sh) * t.ih;
    f32[f + 10] = flash;
    f32[f + 12] = unit;
    // Bytes in memory must read R, G, B, A; Uint32 is little-endian.
    this.u32[f + 13] = color === 0xffffffff ? color : bytes(color);
    this.count++;
  }

  sprite(ver: number, m: Matrix, fr: Frame, x: number, y: number, o: SpriteDrawOptions, color: number, smooth: boolean): void {
    const origin = o.origin;
    const ox = origin ? origin[0] : 0.5;
    const oy = origin ? origin[1] : 0.5;
    const sx = (o.scaleX ?? 1) * (o.flipX ? -1 : 1);
    const sy = (o.scaleY ?? 1) * (o.flipY ? -1 : 1);
    const r = o.rotation ?? 0;
    const flash = o.flash ?? 0;
    // biome-ignore lint/suspicious/noConfusingLabels: one exit for both write paths keeps this inside V8's 460-byte inlining budget.
    written: {
      if (this.armed && ver === this.bver && this.count < this.capacity) {
        const src = fr.image;
        const us = this.unitSrc;
        const sm = this.unitSmooth;
        for (let i = 0; i < this.unitCount; i++)
          if (us[i] === src && sm[i] === smooth) {
            this.write(i, m, fr, x, y, ox, oy, sx, sy, r, color, flash, smooth);
            break written;
          }
      }
      this.place(m, fr, x, y, ox, oy, sx, sy, r, color, flash, smooth);
      const bm = this.bm;
      this.armed =
        this.sprites &&
        !(this.shapes && this.shapes.count > 0) &&
        m[0] === bm[0] &&
        m[1] === bm[1] &&
        m[2] === bm[2] &&
        m[3] === bm[3] &&
        m[4] === bm[4] &&
        m[5] === bm[5];
      this.bver = ver;
    }
    if (this.extras) this.extrasOf(o);
  }

  /** Store `o.user` and `o.user2`, when set, for the instance just written under a custom shader. */
  protected extrasOf(o: SpriteDrawOptions): void {
    if ((o.user === undefined && o.user2 === undefined) || this.lost || this.count === 0) return;
    this.userData ??= new Float32Array(this.capacity * 2);
    const i = (this.count - 1) * 2;
    this.userData[i] = o.user ?? 0;
    this.userData[i + 1] = o.user2 ?? 0;
    this.userUsed = true;
  }

  /** Layers' GPU copies on this context; a lost context drops them all, and they're built again from the layer. */
  protected layers = new WeakMap<Layer, BuiltLayer>();

  replay(layer: Layer, m: Matrix): boolean {
    if (this.lost) return true;
    let built = this.layers.get(layer);
    if (!built) {
      const fresh = this.buildLayer(layer);
      if (!fresh) return false;
      built = fresh;
      this.layers.set(layer, built);
    }
    // Whatever was queued before draws first, so the layer keeps its place in the draw order.
    this.flush();
    const gl = this.gl;
    const p = this.active;
    this.syncView(p);
    gl.uniform4f(p.linear, m[0], m[1], m[2], m[3]);
    gl.uniform2f(p.mt, m[4], m[5]);
    gl.uniform1f(p.snapok, m[1] === 0 && m[2] === 0 ? 1 : 0);
    const info = this.texInfo;
    const resolved: CachedTexture[] = [];
    for (const seg of built.segments) {
      // Textures resolve now, not when recorded: shared hosts' textures and invalidated images stay correct.
      // All of them before binding any: uploading one binds it to the active unit, which would clobber the last.
      resolved.length = 0;
      for (const src of seg.srcs) resolved.push(this.texture(src));
      for (let i = 0; i < resolved.length; i++) {
        const t = resolved[i] as CachedTexture;
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, t.tex);
        gl.bindSampler(i, this.samplerFor(t.tex, seg.smooth[i] === true));
        info[i * 3] = t.iw;
        info[i * 3 + 1] = t.ih;
        info[i * 3 + 2] = t.v0;
      }
      gl.uniform3fv(p.texinfo, info);
      gl.bindVertexArray(seg.vao);
      gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, seg.count);
      this.submitted++;
    }
    gl.bindVertexArray(this.vao);
    // The units now hold the layer's textures: the next sprite resolves its own again.
    this.lastSrc = null;
    this.last = undefined;
    gl.uniform1f(p.snapok, 0);
    return true;
  }

  /**
   * Instances for every sprite in the layer, in the format `write()` uses but with positions kept local and
   * `SNAP` set where `write()` would round, so the shader rounds after the replay transform. Undefined when a
   * sprite was recorded under a scale, rotation or skew (`Draw` then replays the calls one by one).
   */
  protected buildLayer(layer: Layer): BuiltLayer | undefined {
    const items = layer.items;
    for (const it of items) if (it.m[0] !== 1 || it.m[1] !== 0 || it.m[2] !== 0 || it.m[3] !== 1) return undefined;
    const gl = this.gl;
    const built: BuiltLayer = { segments: [] };
    let start = 0;
    while (start < items.length) {
      const srcs: TextureSource[] = [];
      const smooth: boolean[] = [];
      const units: number[] = [];
      let end = start;
      for (; end < items.length; end++) {
        const it = items[end] as (typeof items)[number];
        const src = it.frame.image;
        const sm = it.o.smooth === true;
        let unit = srcs.findIndex((s, i) => s === src && smooth[i] === sm);
        if (unit < 0) {
          if (srcs.length === UNITS) break;
          unit = srcs.push(src) - 1;
          smooth.push(sm);
        }
        units.push(unit);
      }
      const count = end - start;
      const data = new ArrayBuffer(count * STRIDE);
      const f32 = new Float32Array(data);
      const u32 = new Uint32Array(data);
      for (let i = 0; i < count; i++) {
        const it = items[start + i] as (typeof items)[number];
        const o = it.o;
        const fr = it.frame;
        const r = o.rotation ?? 0;
        const f = i * (STRIDE / 4);
        f32[f] = it.x + it.m[4];
        f32[f + 1] = it.y + it.m[5];
        f32[f + 2] = r;
        f32[f + 3] = (o.scaleX ?? 1) * (o.flipX ? -1 : 1);
        f32[f + 4] = (o.scaleY ?? 1) * (o.flipY ? -1 : 1);
        f32[f + 5] = o.origin ? o.origin[0] : 0.5;
        f32[f + 6] = o.origin ? o.origin[1] : 0.5;
        f32[f + 7] = o.flash ?? 0;
        f32[f + 8] = fr.x;
        f32[f + 9] = fr.y;
        f32[f + 10] = fr.w;
        f32[f + 11] = fr.h;
        f32[f + 12] = (units[i] as number) + SPRITE + (!o.smooth && r === 0 ? SNAP : 0);
        u32[f + 13] = it.color === 0xffffffff ? it.color : bytes(it.color);
      }
      const buffer = gl.createBuffer();
      const vao = gl.createVertexArray();
      if (!buffer || !vao) throw new Error("WebGL2: could not create a layer buffer");
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, this.quadBuffer);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
      const attr = (loc: number, size: number, type: number, normalise: boolean, offset: number) => {
        gl.enableVertexAttribArray(loc);
        gl.vertexAttribPointer(loc, size, type, normalise, STRIDE, offset);
        gl.vertexAttribDivisor(loc, 1);
      };
      attr(1, 4, gl.FLOAT, false, 0);
      attr(2, 4, gl.FLOAT, false, 16);
      attr(3, 4, gl.FLOAT, false, 32);
      attr(4, 1, gl.FLOAT, false, 48);
      attr(5, 4, gl.UNSIGNED_BYTE, true, 52);
      built.segments.push({ buffer, vao, count, srcs, smooth });
      start = end;
    }
    gl.bindVertexArray(this.vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    layer.onDispose(() => {
      if (this.layers.get(layer) !== built) return;
      this.layers.delete(layer);
      for (const seg of built.segments) {
        gl.deleteBuffer(seg.buffer);
        gl.deleteVertexArray(seg.vao);
      }
    });
    return built;
  }

  /** The full path for a sprite: falls back to a quad, joins shapes, assigns units, starts the batch transform. */
  private place(
    m: Matrix,
    fr: Frame,
    x: number,
    y: number,
    ox: number,
    oy: number,
    sx: number,
    sy: number,
    r: number,
    color: number,
    flash: number,
    smooth: boolean,
  ): void {
    if (this.lost) return;
    const bm = this.bm;
    const shapes = this.shapes;
    // A sprite under a different transform than the batch's, or joining pending shapes, goes as a quad: same batch.
    if (
      (this.sprites && (m[0] !== bm[0] || m[1] !== bm[1] || m[2] !== bm[2] || m[3] !== bm[3] || m[4] !== bm[4] || m[5] !== bm[5])) ||
      (shapes && shapes.count > 0 && !this.extras)
    ) {
      const q = this.fallback;
      placeAt(m, fr.w, fr.h, x, y, ox, oy, sx, sy, r, q);
      if (!smooth && q[1] === 0 && q[2] === 0) {
        q[4] = pixel(q[4]);
        q[5] = pixel(q[5]);
      }
      this.quad(q, fr.image, fr.x, fr.y, fr.w, fr.h, color, flash, smooth);
      return;
    }
    // Under a custom shader shapes don't take sprites: draw them first, keeping order.
    if (shapes && shapes.count > 0) this.flushShapes();
    const src = fr.image;
    if (src === this.target) throw new Error("spryte: can't draw a render target into itself");
    const t = src === this.lastSrc && this.last ? this.last : this.texture(src);
    const sameAsLast = t === this.last;
    this.remember(src, t);
    if (this.count === this.capacity) this.flush();
    const unit = this.unitFor(t, smooth, sameAsLast, src);
    if (!this.sprites) {
      for (let i = 0; i < 6; i++) bm[i] = m[i] as number;
      this.sprites = true;
    }
    this.write(unit, m, fr, x, y, ox, oy, sx, sy, r, color, flash, smooth);
  }

  /** One sprite instance at the batch's next slot. */
  private write(
    unit: number,
    m: Matrix,
    fr: Frame,
    x: number,
    y: number,
    ox: number,
    oy: number,
    sx: number,
    sy: number,
    r: number,
    color: number,
    flash: number,
    smooth: boolean,
  ): void {
    const f = this.count * (STRIDE / 4);
    const { f32 } = this;
    let flags = unit + SPRITE;
    if (!smooth && r === 0 && m[1] === 0 && m[2] === 0) {
      // Unrotated pixel art: whole pixels, rounded here in double precision as quad callers do.
      const lx = sx * (-ox * fr.w) + x;
      const ly = sy * (-oy * fr.h) + y;
      f32[f] = pixel(m[0] * lx + m[4]);
      f32[f + 1] = pixel(m[3] * ly + m[5]);
      flags += PLACED;
    } else {
      f32[f] = x;
      f32[f + 1] = y;
    }
    f32[f + 2] = r;
    f32[f + 3] = sx;
    f32[f + 4] = sy;
    f32[f + 5] = ox;
    f32[f + 6] = oy;
    f32[f + 7] = flash;
    f32[f + 8] = fr.x;
    f32[f + 9] = fr.y;
    f32[f + 10] = fr.w;
    f32[f + 11] = fr.h;
    f32[f + 12] = flags;
    this.u32[f + 13] = color === 0xffffffff ? color : bytes(color);
    this.count++;
  }

  /** The batch's texture unit for `t` with this filtering, adding one (or flushing a full batch first). */
  private unitFor(t: CachedTexture, smooth: boolean, sameAsLast: boolean, src: TextureSource | null): number {
    // Same texture and filter as the previous quad in this batch: same unit.
    let unit =
      sameAsLast && smooth === this.lastSmooth && this.lastUnit < this.unitCount && this.units[this.lastUnit] === t.tex
        ? this.lastUnit
        : -1;
    if (unit < 0)
      for (let i = 0; i < this.unitCount; i++) {
        if (this.units[i] === t.tex && this.unitSmooth[i] === smooth) {
          unit = i;
          break;
        }
      }
    if (unit < 0) {
      if (this.unitCount === UNITS) this.flush();
      unit = this.unitCount++;
      this.units[unit] = t.tex;
      this.unitSmooth[unit] = smooth;
      this.unitInfo[unit] = t;
      this.unitSrc[unit] = src;
    }
    this.lastUnit = unit;
    this.lastSmooth = smooth;
    return unit;
  }

  quads(
    t: Matrix,
    m: Matrix,
    positions: ArrayLike<number>,
    count: number,
    src: TextureSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    color: number,
    flash: number,
    smooth: boolean,
    snap: boolean,
  ): void {
    if (this.lost || count <= 0) return;
    if (src === this.target) throw new Error("spryte: can't draw a render target into itself");
    // Draw order: everything queued so far goes first.
    this.flush();
    const gl = this.gl;
    const tex = src === this.lastSrc && this.last ? this.last : this.texture(src);
    this.remember(src, tex);
    const c = this.copyPipe;
    gl.useProgram(c.program);
    gl.bindVertexArray(c.vao);
    this.syncView(c);
    gl.uniform4f(c.quad, t[0], t[1], t[2], t[3]);
    gl.uniform2f(c.origin, t[4], t[5]);
    gl.uniform4f(c.linear, m[0], m[1], m[2], m[3]);
    gl.uniform4f(c.uv, sx * tex.iw, tex.v0 + sy * tex.ih, (sx + sw) * tex.iw, tex.v0 + (sy + sh) * tex.ih);
    gl.uniform4f(c.color, (color >>> 24) / 255, ((color >>> 16) & 0xff) / 255, ((color >>> 8) & 0xff) / 255, (color & 0xff) / 255);
    gl.uniform1f(c.flash, flash);
    gl.uniform1f(c.snap, snap ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex.tex);
    gl.bindSampler(0, this.samplerFor(tex.tex, smooth));
    gl.bindBuffer(gl.ARRAY_BUFFER, c.buffer);
    // A Float32Array goes to the GPU as is: no per-copy work on the CPU at all.
    let data: Float32Array;
    if (positions instanceof Float32Array) data = positions;
    else {
      if (this.staging.length < count * 2) this.staging = new Float32Array(count * 2);
      data = this.staging;
      for (let i = 0; i < count * 2; i++) data[i] = positions[i] as number;
    }
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STREAM_DRAW, 0, count * 2);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, count);
    this.submitted++;
    gl.useProgram(this.active.program);
    gl.bindVertexArray(this.vao);
  }

  foreign(run: (raw: RawContext) => void): void {
    if (this.lost) return;
    // Draw order: everything queued so far goes first.
    this.flush();
    const gl = this.gl;
    // Sampler objects override texture parameters: unbound, the caller's own filtering applies.
    for (let i = 0; i < UNITS; i++) gl.bindSampler(i, null);
    run(this.raw);
    this.submitted++;
    this.rebind();
    if (this.target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.targetStore(this.target).fbo);
      gl.viewport(0, 0, this.target.width, this.target.height);
      this.outH = this.target.height;
    } else this.bindOutput();
    this.applyClip(this.clip);
    // The caller may have rebound any texture unit.
    this.lastSrc = null;
    this.last = undefined;
  }

  /**
   * Bind again the state spryte assumes between draws, after other code used the context: program, vertex array,
   * blend, the tests spryte keeps off, colour mask, unpack parameters and texture unit 0. Not the destination or
   * the scissor.
   */
  protected rebind(): void {
    const gl = this.gl;
    gl.useProgram(this.active.program);
    gl.bindVertexArray(this.vao);
    gl.enable(gl.BLEND);
    gl.blendEquation(gl.FUNC_ADD);
    this.applyBlend();
    gl.disable(gl.DEPTH_TEST);
    gl.disable(gl.CULL_FACE);
    gl.disable(gl.POLYGON_OFFSET_FILL);
    gl.disable(gl.SAMPLE_ALPHA_TO_COVERAGE);
    gl.disable(gl.RASTERIZER_DISCARD);
    this.stencil();
    gl.colorMask(true, true, true, true);
    gl.bindBuffer(gl.PIXEL_UNPACK_BUFFER, null);
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, false);
    gl.pixelStorei(gl.UNPACK_COLORSPACE_CONVERSION_WEBGL, gl.BROWSER_DEFAULT_WEBGL);
    gl.pixelStorei(gl.UNPACK_ALIGNMENT, 4);
    gl.pixelStorei(gl.UNPACK_ROW_LENGTH, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_ROWS, 0);
    gl.pixelStorei(gl.UNPACK_SKIP_PIXELS, 0);
    gl.activeTexture(gl.TEXTURE0);
  }

  /** spryte never uses the stencil buffer: its test stays off. Shared mode keeps the host's instead. */
  protected stencil(): void {
    this.gl.disable(this.gl.STENCIL_TEST);
  }

  external(run: (gl: WebGL2RenderingContext, at: ExternalContext) => void): void {
    if (this.lost) return;
    // Draw order: everything queued so far goes first.
    this.flush();
    const gl = this.gl;
    run(gl, {
      width: this.viewW,
      height: this.viewH,
      generation: this.generation,
      link: (vertex, fragment, label) => link(gl, vertex, fragment, label),
      release: (free) => this.releases.add(free),
    });
    this.submitted++;
    gl.useProgram(this.active.program);
    gl.bindVertexArray(this.vao);
  }

  copies(c: CopySpec): void {
    if (this.lost || c.count <= 0) return;
    if (c.mixed) {
      // Frames across images need the sprite program's texture units: one quad per copy.
      const q: Matrix = [1, 0, 0, 1, 0, 0];
      for (let i = 0; i < c.count; i++) {
        const f = frameAt(c, i);
        if (f.image === this.target) throw new Error("spryte: can't draw a render target into itself");
        const color = copyAt(c, i, q, f);
        this.quad(q, f.image, f.x, f.y, f.w, f.h, color, c.flash, c.smooth);
      }
      return;
    }
    const src = c.frame.image;
    if (src === this.target) throw new Error("spryte: can't draw a render target into itself");
    this.flush();
    const gl = this.gl;
    const tex = src === this.lastSrc && this.last ? this.last : this.texture(src);
    this.remember(src, tex);
    const p = this.each;
    const shader = this.shader;
    const prog: EachProgram = shader ? this.eachCustom(shader) : p;
    const at = prog.at;
    gl.useProgram(prog.program);
    gl.bindVertexArray(p.vao);
    this.syncView(prog);
    if (shader) this.syncUniforms(shader, prog as EachCustom);
    const m = c.m;
    gl.uniform4f(at.linear, m[0], m[1], m[2], m[3]);
    gl.uniform2f(at.mt, m[4], m[5]);
    gl.uniform2f(at.origin, c.originX, c.originY);
    gl.uniform2f(at.scale, c.scaleX, c.scaleY);
    gl.uniform1f(at.rot, c.rotation);
    const col = c.color;
    gl.uniform4f(at.color, (col >>> 24) / 255, ((col >>> 16) & 0xff) / 255, ((col >>> 8) & 0xff) / 255, (col & 0xff) / 255);
    gl.uniform1f(at.flash, c.flash);
    gl.uniform1f(at.snap, c.snap ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex.tex);
    gl.bindSampler(0, this.samplerFor(tex.tex, c.smooth));
    const n = c.count;
    const e = c.each;
    // Pointers are set on every call: a field can be its own array, an offset into interleaved records, or absent.
    const bytes = c.stride * 4;
    if (e.stride) {
      gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers[0] as WebGLBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, c.positions as Float32Array, gl.STREAM_DRAW, 0, n * c.stride);
      gl.vertexAttribPointer(1, 2, gl.FLOAT, false, bytes, c.offset * 4);
      gl.enableVertexAttribArray(1);
    } else this.attribute(1, 2, p.buffers[0] as WebGLBuffer, c.positions, n * 2, "staging");
    for (const [loc, field, rest, staging] of [
      [2, e.scale, 1, "stagingScale"],
      [3, e.rotation, 0, "stagingRot"],
      [7, e.user, 0, "stagingUser"],
      [8, e.user2, 0, "stagingUser2"],
    ] as const) {
      if (field === undefined) {
        gl.disableVertexAttribArray(loc);
        gl.vertexAttrib1f(loc, rest);
      } else if (typeof field === "number") {
        gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers[0] as WebGLBuffer);
        gl.vertexAttribPointer(loc, 1, gl.FLOAT, false, bytes, field * 4);
        gl.enableVertexAttribArray(loc);
      } else this.attribute(loc, 1, p.buffers[loc === 7 ? 5 : loc === 8 ? 6 : loc - 1] as WebGLBuffer, field, n, staging);
    }
    const color = e.color;
    if (color === undefined) {
      gl.disableVertexAttribArray(4);
      gl.vertexAttribI4ui(4, 0xffffffff, 0, 0, 0);
    } else {
      if (typeof color === "number") {
        // The record's bits at that offset are read as the packed colour, straight from the same upload.
        gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers[0] as WebGLBuffer);
        gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, bytes, color * 4);
      } else {
        gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers[3] as WebGLBuffer);
        gl.bufferData(gl.ARRAY_BUFFER, color, gl.STREAM_DRAW, 0, n);
        gl.vertexAttribIPointer(4, 1, gl.UNSIGNED_INT, 0, 0);
      }
      gl.enableVertexAttribArray(4);
    }
    if (c.frames) {
      if (this.stagingFrame.length < n * 6) this.stagingFrame = new Float32Array(n * 6);
      const out = this.stagingFrame;
      for (let i = 0; i < n; i++) {
        const f = frameAt(c, i);
        const o = i * 6;
        out[o] = f.x * tex.iw;
        out[o + 1] = tex.v0 + f.y * tex.ih;
        out[o + 2] = (f.x + f.w) * tex.iw;
        out[o + 3] = tex.v0 + (f.y + f.h) * tex.ih;
        out[o + 4] = f.w;
        out[o + 5] = f.h;
      }
      gl.bindBuffer(gl.ARRAY_BUFFER, p.buffers[4] as WebGLBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, out, gl.STREAM_DRAW, 0, n * 6);
      gl.enableVertexAttribArray(5);
      gl.enableVertexAttribArray(6);
    } else {
      const f = c.frame;
      gl.disableVertexAttribArray(5);
      gl.disableVertexAttribArray(6);
      gl.vertexAttrib4f(5, f.x * tex.iw, tex.v0 + f.y * tex.ih, (f.x + f.w) * tex.iw, tex.v0 + (f.y + f.h) * tex.ih);
      gl.vertexAttrib2f(6, f.w, f.h);
    }
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, n);
    this.submitted++;
    gl.useProgram(this.active.program);
    gl.bindVertexArray(this.vao);
  }

  /** Upload one float attribute: a Float32Array as is, anything else through a reused staging array. */
  private attribute(
    loc: number,
    size: number,
    buffer: WebGLBuffer,
    data: ArrayLike<number>,
    length: number,
    staging: "staging" | "stagingScale" | "stagingRot" | "stagingUser" | "stagingUser2",
  ): void {
    const gl = this.gl;
    let out: Float32Array;
    if (data instanceof Float32Array) out = data;
    else {
      if (this[staging].length < length) this[staging] = new Float32Array(length);
      out = this[staging];
      for (let i = 0; i < length; i++) out[i] = data[i] as number;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, out, gl.STREAM_DRAW, 0, length);
    gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
    gl.enableVertexAttribArray(loc);
  }

  setBlend(mode: BlendMode | "mask"): void {
    if (mode === this.blend || this.lost) return;
    this.flush();
    this.blend = mode;
    this.applyBlend();
  }

  setClip(rect: ClipRect | null): void {
    if (this.lost) return;
    this.flush();
    this.clip = rect;
    this.applyClip(rect);
  }

  /** The current `setClip` rectangle, so `foreign` can set the scissor again after code that changed it. */
  protected clip: ClipRect | null = null;

  /** Set the scissor for `rect` (null: none) on the bound destination. */
  protected applyClip(rect: ClipRect | null): void {
    const gl = this.gl;
    if (!rect) {
      gl.disable(gl.SCISSOR_TEST);
      return;
    }
    gl.enable(gl.SCISSOR_TEST);
    // WebGL's scissor origin is bottom-left.
    gl.scissor(rect.x, this.outH - rect.y - rect.h, rect.w, rect.h);
  }

  end(): void {
    this.flush();
    this.gl.disable(this.gl.SCISSOR_TEST);
    if (this.linearOut && !this.lost) this.presentOut();
  }

  resize(): void {
    // The viewport is set from drawingBufferWidth/Height at the start of each frame.
  }

  lend(key: TextureSource, tex: WebGLTexture, w: number, h: number, flipY: boolean): void {
    const cached = this.textures.get(key);
    const ih = flipY ? -1 / h : 1 / h;
    if (cached?.tex === tex && cached.iw === 1 / w && cached.ih === ih) return;
    // The pending batch may hold the old texture or size for this key.
    if (cached) this.flush();
    this.textures.set(key, { tex, iw: 1 / w, ih, v0: flipY ? 1 : 0, borrowed: true, lent: true });
    if (this.lastSrc === key) {
      this.lastSrc = null;
      this.last = undefined;
    }
  }

  update(dst: TextureSource, x: number, y: number, from: HTMLCanvasElement | OffscreenCanvas, w: number, h: number): void {
    // Not uploaded yet: its first use uploads the whole image, which already has this region.
    const cached = this.textures.get(dst);
    // A borrowed texture's contents are the host's to update.
    if (!cached || cached.borrowed) return;
    // Quads already queued this frame read other regions of the texture, so there's no need to flush first.
    const gl = this.gl;
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, cached.tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !isStraight(dst));
    if (from.width === w && from.height === h) gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, gl.RGBA, gl.UNSIGNED_BYTE, from);
    else gl.texSubImage2D(gl.TEXTURE_2D, 0, x, y, w, h, gl.RGBA, gl.UNSIGNED_BYTE, from);
    if (this.mipped.has(cached.tex)) gl.generateMipmap(gl.TEXTURE_2D);
    // Unit 0 is now bound to this texture; the next flush rebinds whatever the batch needs.
  }

  invalidate(src: TextureSource): void {
    // A target's texture is its contents: there is nothing to re-upload.
    if (src instanceof RenderTarget) return;
    const cached = this.textures.get(src);
    if (!cached) return;
    this.flush();
    if (!cached.borrowed) this.gl.deleteTexture(cached.tex);
    this.textures.delete(src);
    if (this.lastSrc === src) {
      this.lastSrc = null;
      this.last = undefined;
    }
  }

  /** Release every GPU object this backend created, so renderers can be created and destroyed repeatedly. */
  dispose(): void {
    const gl = this.gl;
    if (!this.lost) for (const release of this.releases) release();
    this.releases.clear();
    gl.canvas.removeEventListener("webglcontextlost", this.onLost);
    gl.canvas.removeEventListener("webglcontextrestored", this.onRestored);
    if (!this.lost) {
      for (const { tex, borrowed } of this.textures.values()) if (!borrowed) gl.deleteTexture(tex);
      gl.deleteTexture(this.white.tex);
      gl.deleteSampler(this.nearest);
      gl.deleteSampler(this.linear);
      gl.deleteSampler(this.trilinear);
      gl.deleteBuffer(this.instanceBuffer);
      gl.deleteBuffer(this.quadBuffer);
      gl.deleteVertexArray(this.vao);
      gl.deleteProgram(this.main.program);
      for (const custom of this.customs.values()) gl.deleteProgram(custom.program);
      for (const custom of this.eachCustoms.values()) gl.deleteProgram(custom.program);
      for (const { fbo } of this.targets.values()) gl.deleteFramebuffer(fbo);
      gl.deleteProgram(this.copyPipe.program);
      gl.deleteVertexArray(this.copyPipe.vao);
      gl.deleteBuffer(this.copyPipe.buffer);
      gl.deleteProgram(this.each.program);
      gl.deleteVertexArray(this.each.vao);
      for (const b of this.each.buffers) gl.deleteBuffer(b);
      if (this.shapePipe) {
        gl.deleteProgram(this.shapePipe.program);
        gl.deleteVertexArray(this.shapePipe.vao);
        gl.deleteBuffer(this.shapePipe.buffer);
        gl.deleteBuffer(this.shapePipe.indices);
      }
    }
    this.textures.clear();
    this.targets.clear();
    this.customs.clear();
    this.eachCustoms.clear();
    this.lastSrc = null;
    this.last = undefined;
  }

  setShader(shader: Shader | null): void {
    if (shader === this.shader) return;
    this.flush();
    // Compile before changing any state: a shader that fails to compile throws and leaves the renderer as it was.
    const next = this.lost ? null : shader ? this.custom(shader) : this.main;
    // Values set before the shader was compiled are checked now, also before any state changes.
    if (shader && next)
      try {
        this.checkAll(shader, next as CustomProgram, this.target);
      } catch (e) {
        this.gl.useProgram(this.active.program);
        throw e;
      }
    if (this.shader) this.shader.onChange = undefined;
    this.shader = shader;
    this.extras = shader !== null;
    if (!next) return;
    this.active = next;
    this.gl.useProgram(next.program);
    // Uniform changes are checked, then flush the batch drawn with the old values first.
    if (shader)
      shader.onChange = (name, value) => {
        checkUniform(this.gl, next as CustomProgram, this.target, name, value);
        this.flush();
      };
  }

  /** Throw if any of `shader`'s values can't go in `p`'s uniforms while drawing into `target`. */
  private checkAll(shader: Shader, p: CustomProgram, target: RenderTarget | null): void {
    for (const [name, value] of shader.uniforms) checkUniform(this.gl, p, target, name, value);
    for (const [name, { source }] of shader.textures) checkUniform(this.gl, p, target, name, source);
  }

  setTarget(target: RenderTarget | null, clear: number | null, width: number, height: number): void {
    if (this.lost) {
      this.target = target;
      return;
    }
    // A custom shader can't sample the target it draws into.
    if (this.shader) this.checkAll(this.shader, this.active as CustomProgram, target);
    this.flush();
    const gl = this.gl;
    if (target) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, this.targetStore(target).fbo);
      gl.viewport(0, 0, target.width, target.height);
      this.outH = target.height;
      // The target's texture may still be bound to a unit: by the batch that last drew it, a copy, a layer or its
      // own creation. Every program samples all the units, so the next draw would read the texture it writes, a
      // feedback loop WebGL rejects (#118). Only some of those bindings are tracked: rebind them all.
      const white = this.white.tex;
      for (let i = UNITS - 1; i >= 0; i--) {
        gl.activeTexture(gl.TEXTURE0 + i);
        gl.bindTexture(gl.TEXTURE_2D, white);
      }
    } else this.bindOutput();
    this.target = target;
    this.viewW = width;
    this.viewH = height;
    if (clear !== null) this.clearTo(clear);
  }

  disposeTarget(target: RenderTarget): void {
    if (target === this.target) throw new Error("spryte: can't dispose a render target while drawing into it");
    const store = this.targets.get(target);
    if (!store) return;
    this.flush();
    if (!this.lost) {
      this.gl.deleteFramebuffer(store.fbo);
      this.gl.deleteTexture(store.cached.tex);
    }
    this.targets.delete(target);
    this.textures.delete(target);
    if (this.lastSrc === target) {
      this.lastSrc = null;
      this.last = undefined;
    }
  }

  /** A target's framebuffer and texture, created on first use. */
  protected targetStore(target: RenderTarget): { fbo: WebGLFramebuffer; cached: CachedTexture } {
    let store = this.targets.get(target);
    if (store) return store;
    const gl = this.gl;
    const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
    if (target.width > max || target.height > max)
      throw new Error(`spryte: render target ${target.width}×${target.height} is larger than this GPU's limit of ${max}×${max}`);
    const tex = gl.createTexture();
    const fbo = gl.createFramebuffer();
    if (!tex || !fbo) throw new Error("WebGL2: could not create a render target");
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    if (target.format === "rgba16f" && this.supportsTarget("rgba16f")) {
      // Half floats hold linear values as written, so they need no sRGB storage under linear blending.
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA16F, target.width, target.height, 0, gl.RGBA, gl.HALF_FLOAT, null);
    } else {
      // Linear mode keeps colour targets in sRGB too, so blending into them is in linear light; data targets stay raw.
      const format = this.linearOut && !isData(target) ? gl.SRGB8_ALPHA8 : gl.RGBA;
      gl.texImage2D(gl.TEXTURE_2D, 0, format, target.width, target.height, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    }
    this.wrap();
    const previous = this.target ? (this.targets.get(this.target)?.fbo ?? null) : this.outputFramebuffer();
    gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
    gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      gl.bindFramebuffer(gl.FRAMEBUFFER, previous);
      gl.deleteFramebuffer(fbo);
      gl.deleteTexture(tex);
      throw new Error(
        `spryte: render target ${target.width}×${target.height} could not be created (framebuffer status 0x${status.toString(16)})`,
      );
    }
    // Start transparent, not with whatever the driver left in that memory.
    const scissor = gl.isEnabled(gl.SCISSOR_TEST);
    if (scissor) gl.disable(gl.SCISSOR_TEST);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT);
    if (scissor) gl.enable(gl.SCISSOR_TEST);
    gl.bindFramebuffer(gl.FRAMEBUFFER, previous);
    // Rendered contents are already premultiplied, and stored bottom row first.
    store = { fbo, cached: { tex, iw: 1 / target.width, ih: -1 / target.height, v0: 1 } };
    this.targets.set(target, store);
    this.textures.set(target, store.cached);
    return store;
  }

  private eachPipeline(quad: WebGLBuffer): EachPipeline {
    const gl = this.gl;
    const program = link(gl, EACH_VERT, EACH_FRAG);
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const buffers: WebGLBuffer[] = [];
    for (const [loc, size] of [
      [1, 2],
      [2, 1],
      [3, 1],
      [4, 1],
      [5, 4],
      [7, 1],
      [8, 1],
    ] as const) {
      const b = gl.createBuffer();
      if (!b) throw new Error("WebGL2: could not create buffer");
      buffers.push(b);
      gl.bindBuffer(gl.ARRAY_BUFFER, b);
      if (loc === 4) gl.vertexAttribIPointer(loc, size, gl.UNSIGNED_INT, 0, 0);
      else gl.vertexAttribPointer(loc, size, gl.FLOAT, false, 0, 0);
      gl.vertexAttribDivisor(loc, 1);
    }
    // The frame buffer interleaves uv (location 5) and size (location 6): 6 floats per copy.
    gl.bindBuffer(gl.ARRAY_BUFFER, buffers[4] as WebGLBuffer);
    gl.vertexAttribPointer(5, 4, gl.FLOAT, false, 24, 0);
    gl.vertexAttribPointer(6, 2, gl.FLOAT, false, 24, 16);
    gl.vertexAttribDivisor(6, 1);
    return { ...eachProgram(gl, program), vao, buffers };
  }

  /** A custom shader's effect compiled against the per-copy vertex stage, on first use. */
  protected eachCustom(shader: Shader): EachCustom {
    let p = this.eachCustoms.get(shader);
    if (p) return p;
    const gl = this.gl;
    // #line makes compile errors point at lines in the user's source.
    const program = link(gl, EACH_VERT, `${EACH_FRAG_HEADER}#line 1\n${shader.source}\n${EACH_FRAG_MAIN}`, "custom shader");
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);
    p = { ...eachProgram(gl, program), slots: this.slotsOf(program) };
    this.eachCustoms.set(shader, p);
    return p;
  }

  private copyPipeline(quad: WebGLBuffer): CopyPipeline {
    const gl = this.gl;
    const program = link(gl, COPY_VERT, COPY_FRAG);
    gl.useProgram(program);
    gl.uniform1i(gl.getUniformLocation(program, "u_tex"), 0);
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, quad);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
    const buffer = gl.createBuffer();
    if (!buffer) throw new Error("WebGL2: could not create buffer");
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(1, 1);
    const at = (name: string) => gl.getUniformLocation(program, name);
    return {
      program,
      vao,
      buffer,
      view: at("u_view"),
      w: -1,
      h: -1,
      quad: at("u_quad"),
      origin: at("u_origin"),
      linear: at("u_linear"),
      uv: at("u_uv"),
      color: at("u_color"),
      flash: at("u_flash"),
      snap: at("u_snap"),
    };
  }

  path(
    m: Matrix,
    points: ArrayLike<number>,
    n: number,
    closed: boolean,
    width: number,
    color: number,
    aa: number,
    tessellator: new () => ShapeBuffer,
  ): void {
    if (this.lost) return;
    // Shapes and sprites share one draw order: send queued sprites first.
    if (this.count > 0) this.flush();
    this.shapes ??= new tessellator();
    this.shapes.add(m, points, n, closed, width, bytes(color), aa);
  }

  mesh(
    m: Matrix,
    src: TextureSource,
    sx: number,
    sy: number,
    _sw: number,
    _sh: number,
    xy: ArrayLike<number>,
    uv: ArrayLike<number>,
    indices: ArrayLike<number> | null,
    icount: number,
    color: number,
    flash: number,
    smooth: boolean,
    triangles: new () => ShapeBuffer,
  ): void {
    if (this.lost) return;
    if (src === this.target) throw new Error("spryte: can't draw a render target into itself");
    // Meshes draw in the shape batch, after any queued sprites.
    if (this.count > 0) this.flush();
    const t = src === this.lastSrc && this.last ? this.last : this.texture(src);
    const sameAsLast = t === this.last;
    this.remember(src, t);
    // May flush a batch with all units taken; nothing of this mesh is written yet.
    const unit = this.unitFor(t, smooth, sameAsLast, src);
    this.shapes ??= new triangles();
    this.shapes.mesh(m, xy, uv, indices, icount, sx * t.iw, t.v0 + sy * t.ih, t.iw, t.ih, bytes(color), flash, unit);
  }

  protected flushShapes(): void {
    const s = this.shapes;
    if (!s || s.count === 0) return;
    if (this.lost) {
      s.count = 0;
      s.icount = 0;
      return;
    }
    const gl = this.gl;
    this.shapePipe ??= this.shapePipeline();
    const p = this.shapePipe;
    // Textures of sprites that joined the batch.
    for (let i = 0; i < this.unitCount; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.units[i] ?? null);
      gl.bindSampler(i, this.samplerFor(this.units[i], this.unitSmooth[i] === true));
    }
    this.unitCount = 0;
    this.armed = false;
    gl.useProgram(p.program);
    gl.bindVertexArray(p.vao);
    this.syncView(p);
    gl.bindBuffer(gl.ARRAY_BUFFER, p.buffer);
    gl.bufferData(gl.ARRAY_BUFFER, s.f32, gl.STREAM_DRAW, 0, s.count * 6);
    // The index buffer is part of the shape VAO's state.
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, s.indices, gl.STREAM_DRAW, 0, s.icount);
    gl.drawElements(gl.TRIANGLES, s.icount, gl.UNSIGNED_INT, 0);
    this.submitted++;
    s.count = 0;
    s.icount = 0;
    gl.useProgram(this.active.program);
    gl.bindVertexArray(this.vao);
  }

  protected shapePipeline(): ShapePipeline {
    const gl = this.gl;
    const program = link(gl, SHAPE_VERT, FRAG, "shape");
    gl.useProgram(program);
    gl.uniform1iv(
      gl.getUniformLocation(program, "u_tex"),
      Array.from({ length: UNITS }, (_, i) => i),
    );
    const vao = gl.createVertexArray();
    const buffer = gl.createBuffer();
    const indices = gl.createBuffer();
    if (!buffer || !indices) throw new Error("WebGL2: could not create shape buffer");
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, indices);
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 4, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 4, gl.UNSIGNED_BYTE, true, 24, 16);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 4, gl.UNSIGNED_BYTE, true, 24, 20);
    return { program, view: gl.getUniformLocation(program, "u_view"), w: -1, h: -1, vao, buffer, indices };
  }

  protected flush(): void {
    this.flushShapes();
    if (this.lost || this.count === 0) {
      if (this.userUsed) this.userData?.fill(0);
      this.userUsed = false;
      this.count = 0;
      this.unitCount = 0;
      this.armed = false;
      this.sprites = false;
      return;
    }
    const gl = this.gl;
    const p = this.active;
    // Before the batch's units: the first use of a shader texture uploads it through unit 0.
    if (this.shader) this.syncUniforms(this.shader, p as CustomProgram);
    for (let i = 0; i < this.unitCount; i++) {
      gl.activeTexture(gl.TEXTURE0 + i);
      gl.bindTexture(gl.TEXTURE_2D, this.units[i] ?? null);
      gl.bindSampler(i, this.samplerFor(this.units[i], this.unitSmooth[i] === true));
    }
    this.syncView(p);
    if (this.sprites) {
      const bm = this.bm;
      gl.uniform4f(p.linear, bm[0], bm[1], bm[2], bm[3]);
      gl.uniform2f(p.mt, bm[4], bm[5]);
      const info = this.texInfo;
      for (let i = 0; i < this.unitCount; i++) {
        const t = this.unitInfo[i] as CachedTexture;
        info[i * 3] = t.iw;
        info[i * 3 + 1] = t.ih;
        info[i * 3 + 2] = t.v0;
      }
      gl.uniform3fv(p.texinfo, info);
      this.sprites = false;
    }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.instanceBuffer);
    // Fresh storage for every batch, as the other streamed buffers get. Rewriting the start of the buffer with
    // bufferSubData made the GPU finish the frame's earlier batches first: on a Mali-G715 phone, 200 batch breaks
    // took 253 ms a frame that way and 16.8 ms (the display's refresh) this way. Writing each batch further along
    // the same buffer was worse still (1.6 s), so it's a new allocation each time.
    gl.bufferData(gl.ARRAY_BUFFER, this.f32, gl.STREAM_DRAW, 0, this.count * (STRIDE / 4));
    const user = this.userUsed ? this.userData : undefined;
    if (user) {
      this.userBuffer ??= this.createUserBuffer();
      gl.bindBuffer(gl.ARRAY_BUFFER, this.userBuffer);
      gl.bufferData(gl.ARRAY_BUFFER, user, gl.STREAM_DRAW, 0, this.count * 2);
      gl.enableVertexAttribArray(USER_LOC);
      // Disabled, the attribute reads the context-wide constant, which other programs on this context may have set.
    } else if (this.shader) gl.vertexAttrib2f(USER_LOC, 0, 0);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 4, this.count);
    if (user) {
      gl.disableVertexAttribArray(USER_LOC);
      user.fill(0, 0, this.count * 2);
      this.userUsed = false;
    }
    this.submitted++;
    this.count = 0;
    this.unitCount = 0;
    this.armed = false;
  }

  /** The buffer behind `USER_LOC` in the batch VAO, which must be bound. */
  private createUserBuffer(): WebGLBuffer {
    const gl = this.gl;
    const b = gl.createBuffer();
    if (!b) throw new Error("WebGL2: could not create instance buffer");
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, this.capacity * 8, gl.DYNAMIC_DRAW);
    gl.vertexAttribPointer(USER_LOC, 2, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(USER_LOC, 1);
    return b;
  }

  /** Upload `u_view` to a program if the destination size changed since it last drew. The program must be bound. */
  protected syncView(p: ProgramInfo): void {
    if (p.w === this.viewW && p.h === this.viewH) return;
    this.gl.uniform2f(p.view, this.viewW, this.viewH);
    p.w = this.viewW;
    p.h = this.viewH;
  }

  /**
   * Upload a custom shader's uniforms and bind its textures. The program must be bound. Call it before binding the
   * batch's own units: uploading a texture on first use goes through unit 0. Values were checked (`checkUniform`)
   * when set or when the shader or target changed, so this never throws mid-flush; anything else is skipped.
   */
  private syncUniforms(shader: Shader, p: { program: WebGLProgram; slots: Map<string, Slot> }): void {
    const gl = this.gl;
    for (const [name, value] of shader.uniforms) {
      const slot = slotFor(gl, p, name);
      // Unused uniforms are optimised away by the compiler: nothing to set.
      if (slot.loc === null) continue;
      const loc = slot.loc;
      if (typeof value === "number") gl.uniform1f(loc, value);
      else if (isArrayValue(slot, value)) {
        const per = floatsPer(gl, slot.type);
        if (per === 1) gl.uniform1fv(loc, value);
        else if (per === 2) gl.uniform2fv(loc, value);
        else if (per === 3) gl.uniform3fv(loc, value);
        else if (per === 4) gl.uniform4fv(loc, value);
      } else if (value.length === 2) gl.uniform2f(loc, value[0] as number, value[1] as number);
      else if (value.length === 3) gl.uniform3f(loc, value[0] as number, value[1] as number, value[2] as number);
      else gl.uniform4f(loc, value[0] as number, value[1] as number, value[2] as number, value[3] as number);
    }
    for (const [name, { source, smooth }] of shader.textures) {
      const slot = slotFor(gl, p, name);
      if (slot.loc === null || slot.unit < 0 || source === this.target) continue;
      const t = this.texture(source);
      gl.activeTexture(gl.TEXTURE0 + slot.unit);
      gl.bindTexture(gl.TEXTURE_2D, t.tex);
      gl.bindSampler(slot.unit, this.samplerFor(t.tex, smooth));
    }
  }

  protected custom(shader: Shader): CustomProgram {
    let p = this.customs.get(shader);
    if (p) return p;
    const gl = this.gl;
    // #line makes compile errors point at lines in the user's source.
    const program = link(gl, CUSTOM_VERT, `${CUSTOM_FRAG_HEADER}#line 1\n${shader.source}\n${FRAG_MAIN}`, "custom shader");
    gl.useProgram(program);
    gl.uniform1iv(
      gl.getUniformLocation(program, "u_tex"),
      Array.from({ length: UNITS }, (_, i) => i),
    );
    p = { ...batchProgram(gl, program), slots: this.slotsOf(program) };
    this.customs.set(shader, p);
    return p;
  }

  /** `customSlots` for a custom program just bound. If it throws, the program goes and the active one is bound again. */
  protected slotsOf(program: WebGLProgram): Map<string, Slot> {
    try {
      return customSlots(this.gl, program);
    } catch (e) {
      this.gl.useProgram(this.active.program);
      this.gl.deleteProgram(program);
      throw e;
    }
  }

  protected texture(src: TextureSource): CachedTexture {
    const hit = this.textures.get(src);
    if (hit) return hit;
    if (src instanceof RenderTarget) return this.targetStore(src).cached;
    if (src instanceof CompressedTexture) return this.uploadCompressed(src);
    if (src instanceof ExternalTexture) throw new Error("spryte: an ExternalTexture is drawn only after draw.lend gives it a texture");
    const w = "naturalWidth" in src ? src.naturalWidth : src.width;
    const h = "naturalHeight" in src ? src.naturalHeight : src.height;
    // An image still loading is 0×0: nothing to upload, and nothing to remember.
    if (w === 0 || h === 0) return this.white;
    const b = this.borrow(src);
    if (b) {
      const cached: CachedTexture = b.flipY
        ? { tex: b.texture, iw: 1 / b.width, ih: -1 / b.height, v0: 1, borrowed: true }
        : { tex: b.texture, iw: 1 / b.width, ih: 1 / b.height, v0: 0, borrowed: true };
      this.textures.set(src, cached);
      return cached;
    }
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("WebGL2: could not create texture");
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, !isStraight(src));
    // Linear mode stores colour images as sRGB so sampling returns linear light; data images (asData) stay raw.
    const format = this.linearOut && !isData(src) ? gl.SRGB8_ALPHA8 : gl.RGBA;
    gl.texImage2D(gl.TEXTURE_2D, 0, format, gl.RGBA, gl.UNSIGNED_BYTE, src);
    this.wrap();
    if (this.mipmaps) {
      gl.generateMipmap(gl.TEXTURE_2D);
      this.mipped.add(tex);
    }
    const cached = { tex, iw: 1 / w, ih: 1 / h, v0: 0 };
    this.textures.set(src, cached);
    // Unit 0 is now bound to this texture; the next flush rebinds whatever the batch needs.
    return cached;
  }

  /** GL formats for each compression family this GPU decodes, probed once. */
  private compressedGl(): Map<CompressedFormat, { unorm: number; srgb: number }> {
    if (this.gpuFormats) return this.gpuFormats;
    const gl = this.gl;
    const m = new Map<CompressedFormat, { unorm: number; srgb: number }>();
    if (gl.getExtension("EXT_texture_compression_bptc")) m.set("bc7", { unorm: 0x8e8c, srgb: 0x8e8d });
    if (gl.getExtension("WEBGL_compressed_texture_etc")) m.set("etc2", { unorm: 0x9278, srgb: 0x9279 });
    if (gl.getExtension("WEBGL_compressed_texture_astc")) m.set("astc4x4", { unorm: 0x93b0, srgb: 0x93d0 });
    this.gpuFormats = m;
    return m;
  }

  get compressedFormats(): ReadonlySet<CompressedFormat> {
    return new Set(this.compressedGl().keys());
  }

  private uploadCompressed(src: CompressedTexture): CachedTexture {
    const formats = this.compressedGl().get(src.format);
    if (!formats) throw new Error(`spryte: this GPU can't decode ${src.format}; check draw.compressedFormats before loading it`);
    if (import.meta.env?.DEV && !src.premultiplied && !isStraight(src))
      console.warn(
        "spryte: compressed texture wasn't premultiplied when encoded, so its edges blend too bright; encode with premultiplied alpha",
      );
    const gl = this.gl;
    const tex = gl.createTexture();
    if (!tex) throw new Error("WebGL2: could not create texture");
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    const format = this.linearOut && !isData(src) ? formats.srgb : formats.unorm;
    src.levels.forEach((level, i) => {
      gl.compressedTexImage2D(gl.TEXTURE_2D, i, format, Math.max(1, src.width >> i), Math.max(1, src.height >> i), 0, level);
    });
    this.wrap();
    // Smooth sampling uses the file's mip chain when it has one; spryte can't generate mips for compressed data.
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAX_LEVEL, src.levels.length - 1);
    if (src.levels.length > 1) this.mipped.add(tex);
    const cached = { tex, iw: 1 / src.width, ih: 1 / src.height, v0: 0 };
    this.textures.set(src, cached);
    return cached;
  }

  /** Drop borrowed textures, so the next use asks the host again: it may have freed or replaced them since. */
  protected forgetBorrowed(): void {
    for (const [src, cached] of this.textures) if (cached.borrowed && !cached.lent) this.textures.delete(src);
    if (this.last?.borrowed && !this.last.lent) {
      this.lastSrc = null;
      this.last = undefined;
    }
  }

  /** A host's texture for `src`, drawn instead of an upload. None here; `SharedBackend` asks the host. */
  protected borrow(_src: ImageSource): BorrowedTexture | null {
    return null;
  }

  /** Texture parameters for the bound texture. Filtering comes from the samplers; this keeps the texture complete without them. */
  private wrap(): void {
    const gl = this.gl;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  }

  private samplerFor(tex: WebGLTexture | null | undefined, smooth: boolean): WebGLSampler {
    if (!smooth) return this.nearest;
    return tex && this.mipped.has(tex) ? this.trilinear : this.linear;
  }

  protected applyBlend(): void {
    const gl = this.gl;
    // Colours are premultiplied, so each mode is one blendFunc.
    const b = this.blend;
    if (b === "add") gl.blendFunc(gl.ONE, gl.ONE);
    else if (b === "multiply") gl.blendFunc(gl.DST_COLOR, gl.ONE_MINUS_SRC_ALPHA);
    else if (b === "screen") gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_COLOR);
    else if (b === "erase") gl.blendFunc(gl.ZERO, gl.ONE_MINUS_SRC_ALPHA);
    else if (b === "mask") gl.blendFunc(gl.ZERO, gl.SRC_ALPHA);
    else gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
  }
}

/** 0xRRGGBBAA as a Uint32 whose little-endian bytes read R, G, B, A. */
function bytes(color: number): number {
  return ((color & 0xff) << 24) | (((color >>> 8) & 0xff) << 16) | (((color >>> 16) & 0xff) << 8) | (color >>> 24);
}

function sampler(gl: WebGL2RenderingContext, min: number, mag = min): WebGLSampler {
  const s = gl.createSampler();
  if (!s) throw new Error("WebGL2: could not create sampler");
  gl.samplerParameteri(s, gl.TEXTURE_MIN_FILTER, min);
  gl.samplerParameteri(s, gl.TEXTURE_MAG_FILTER, mag);
  gl.samplerParameteri(s, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
  gl.samplerParameteri(s, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  return s;
}

export function batchProgram(gl: WebGL2RenderingContext, program: WebGLProgram): BatchProgram {
  const at = (name: string) => gl.getUniformLocation(program, name);
  return {
    program,
    view: at("u_view"),
    w: -1,
    h: -1,
    linear: at("u_linear"),
    mt: at("u_mt"),
    snapok: at("u_snapok"),
    texinfo: at("u_texinfo[0]"),
  };
}

export function link(gl: WebGL2RenderingContext, vs: string, fs: string, label = "WebGL2"): WebGLProgram {
  const pre = prelude(linearContexts.has(gl));
  const compile = (type: number, source: string) => {
    const shader = gl.createShader(type);
    if (!shader) throw new Error("WebGL2: could not create shader");
    gl.shaderSource(shader, source.replace(/^(\s*#version[^\n]*\n)/, `$1${pre}`));
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const log = gl.getShaderInfoLog(shader);
      gl.deleteShader(shader);
      throw new Error(`spryte: ${label} failed to compile:\n${log}`);
    }
    return shader;
  };
  const vertex = compile(gl.VERTEX_SHADER, vs);
  let fragment: WebGLShader;
  try {
    fragment = compile(gl.FRAGMENT_SHADER, fs);
  } catch (e) {
    gl.deleteShader(vertex);
    throw e;
  }
  const program = gl.createProgram();
  gl.attachShader(program, vertex);
  gl.attachShader(program, fragment);
  gl.linkProgram(program);
  // The linked program keeps the compiled code; the shader objects can go either way.
  gl.deleteShader(vertex);
  gl.deleteShader(fragment);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const log = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`spryte: ${label} failed to link:\n${log}`);
  }
  return program;
}
