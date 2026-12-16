import { type Backend, type BlendMode, type ClipRect, type Matrix, pixel, type RawContext, type TextureSource } from "./backend.js";
import { rgbaToCss } from "./color.js";
import { type CopySpec, copyAt, frameAt } from "./copies.js";
import { CompressedTexture } from "./ktx2.js";
import type { Shader } from "./shader.js";
import { ExternalTexture, RenderTarget } from "./target.js";

type Surface = HTMLCanvasElement | OffscreenCanvas;

/**
 * Canvas 2D fallback for the `draw` API. Same output for solid shapes, sprites, text and alpha.
 * Canvas 2D has no per-draw tint, so tinted or flashed textures (text, bitmap fonts, `tint`, `flash`) are
 * recoloured once on the CPU (getImageData) and cached per source, frame, colour and flash; render target
 * sources are recoloured on every draw. Untinted draws skip all of this. Anti-aliased edges of rotated or
 * fractionally placed sprites can differ slightly from WebGL2: that's Canvas 2D's own rasteriser.
 */
export class Canvas2DBackend implements Backend {
  readonly kind = "2d" as const;
  readonly raw: RawContext;
  /** Where drawing goes: the canvas's context, or a render target's while inside `draw.into`. */
  private ctx: CanvasRenderingContext2D;
  private readonly screen: CanvasRenderingContext2D;
  private screenScale = 1;
  private readonly surfaces = new WeakMap<RenderTarget, Surface>();
  private target: RenderTarget | null = null;
  private warnedShader = false;
  private warnedCompressed = false;
  private warnedFilter = false;
  private scale = 1;
  private smoothing: boolean | undefined;
  private scratch: HTMLCanvasElement | OffscreenCanvas | undefined;
  /** Recoloured frames per source, keyed by rect, tint and flash. */
  private shades = new WeakMap<object, Map<string, Surface>>();
  /** The last tinted region handed out, checked before building a cache key. */
  private memo: { src: CanvasImageSource; x: number; y: number; w: number; h: number; rgb: number; f: number; out: Surface } | null = null;
  private clipped = false;
  private blendMode: BlendMode | "mask" = "normal";

  constructor(ctx: CanvasRenderingContext2D) {
    this.ctx = ctx;
    this.screen = ctx;
    this.raw = { kind: "2d", ctx };
  }

  begin(clear: number | null, width: number, height: number, scale: number): void {
    this.ctx = this.screen;
    this.target = null;
    this.scale = scale;
    this.screenScale = scale;
    const ctx = this.ctx;
    ctx.setTransform(scale, 0, 0, scale, 0, 0);
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = "source-over";
    if (clear === null) return;
    // A see-through clear colour replaces last frame instead of blending over it.
    if ((clear & 0xff) < 255) ctx.clearRect(0, 0, width, height);
    ctx.fillStyle = rgbaToCss(clear);
    ctx.fillRect(0, 0, width, height);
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
    if (src !== null && src === this.target) throw new Error("spryte: can't draw a render target into itself");
    const ctx = this.ctx;
    const s = this.scale;
    ctx.setTransform(m[0] * s, m[1] * s, m[2] * s, m[3] * s, m[4] * s, m[5] * s);
    if (!src) {
      ctx.globalAlpha = 1;
      ctx.fillStyle = rgbaToCss(color);
      ctx.fillRect(0, 0, 1, 1);
      return;
    }
    if (this.smoothing !== smooth) {
      ctx.imageSmoothingEnabled = smooth;
      this.smoothing = smooth;
    }
    const image = this.drawable(src);
    if (!image) return;
    ctx.globalAlpha = (color & 0xff) / 255;
    const rgb = color >>> 8;
    if (rgb === 0xffffff && !(flash > 0)) ctx.drawImage(image, sx, sy, sw, sh, 0, 0, 1, 1);
    else ctx.drawImage(this.shaded(image, src instanceof RenderTarget, sx, sy, sw, sh, rgb, flash), 0, 0, sw, sh, 0, 0, 1, 1);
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
    const q: Matrix = [t[0], t[1], t[2], t[3], 0, 0];
    for (let i = 0; i < count; i++) {
      const x = positions[i * 2] as number;
      const y = positions[i * 2 + 1] as number;
      q[4] = t[4] + m[0] * x + m[2] * y;
      q[5] = t[5] + m[1] * x + m[3] * y;
      if (snap) {
        q[4] = pixel(q[4]);
        q[5] = pixel(q[5]);
      }
      this.quad(q, src, sx, sy, sw, sh, color, flash, smooth);
    }
  }

  copies(c: CopySpec): void {
    const q: Matrix = [1, 0, 0, 1, 0, 0];
    for (let i = 0; i < c.count; i++) {
      const f = frameAt(c, i);
      const color = copyAt(c, i, q, f);
      this.quad(q, f.image, f.x, f.y, f.w, f.h, color, c.flash, c.smooth);
    }
  }

  mesh(
    m: Matrix,
    src: TextureSource,
    sx: number,
    sy: number,
    sw: number,
    sh: number,
    xy: ArrayLike<number>,
    uv: ArrayLike<number>,
    indices: ArrayLike<number> | null,
    icount: number,
    color: number,
    flash: number,
    smooth: boolean,
  ): void {
    if (src === this.target) throw new Error("spryte: can't draw a render target into itself");
    const ctx = this.ctx;
    const s = this.scale;
    if (this.smoothing !== smooth) {
      ctx.imageSmoothingEnabled = smooth;
      this.smoothing = smooth;
    }
    const image = this.drawable(src);
    if (!image) return;
    const rgb = color >>> 8;
    const plain = rgb === 0xffffff && !(flash > 0);
    const tex = plain ? image : this.shaded(image, src instanceof RenderTarget, sx, sy, sw, sh, rgb, flash);
    // Each clipped triangle grows by half a device pixel, so shared edges overlap instead of showing a gap.
    const pad = 0.5 / (s * Math.sqrt(Math.abs(m[0] * m[3] - m[1] * m[2])) || 1);
    const n = xy.length >> 1;
    for (let t = 0; t + 2 < icount; t += 3) {
      const i0 = indices ? (indices[t] as number) : t;
      const i1 = indices ? (indices[t + 1] as number) : t + 1;
      const i2 = indices ? (indices[t + 2] as number) : t + 2;
      if (!(i0 >= 0 && i0 < n && i1 >= 0 && i1 < n && i2 >= 0 && i2 < n))
        throw new Error(`spryte: mesh index out of range in triangle ${t / 3} (${n} vertices)`);
      const x0 = xy[i0 * 2] as number;
      const y0 = xy[i0 * 2 + 1] as number;
      const x1 = xy[i1 * 2] as number;
      const y1 = xy[i1 * 2 + 1] as number;
      const x2 = xy[i2 * 2] as number;
      const y2 = xy[i2 * 2 + 1] as number;
      const u0 = uv[i0 * 2] as number;
      const v0 = uv[i0 * 2 + 1] as number;
      const u1 = uv[i1 * 2] as number;
      const v1 = uv[i1 * 2 + 1] as number;
      const u2 = uv[i2 * 2] as number;
      const v2 = uv[i2 * 2 + 1] as number;
      // The affine map from source pixels to local units that takes each uv to its vertex.
      const du1 = u1 - u0;
      const dv1 = v1 - v0;
      const du2 = u2 - u0;
      const dv2 = v2 - v0;
      const det = du1 * dv2 - du2 * dv1;
      if (det === 0) continue;
      const dx1 = x1 - x0;
      const dy1 = y1 - y0;
      const dx2 = x2 - x0;
      const dy2 = y2 - y0;
      const a = (dx1 * dv2 - dx2 * dv1) / det;
      const b = (dy1 * dv2 - dy2 * dv1) / det;
      const c = (dx2 * du1 - dx1 * du2) / det;
      const d = (dy2 * du1 - dy1 * du2) / det;
      const cx = (x0 + x1 + x2) / 3;
      const cy = (y0 + y1 + y2) / 3;
      ctx.save();
      ctx.setTransform(m[0] * s, m[1] * s, m[2] * s, m[3] * s, m[4] * s, m[5] * s);
      ctx.beginPath();
      grow(ctx, x0, y0, cx, cy, pad, true);
      grow(ctx, x1, y1, cx, cy, pad, false);
      grow(ctx, x2, y2, cx, cy, pad, false);
      ctx.closePath();
      ctx.clip();
      ctx.transform(a, b, c, d, x0 - a * u0 - c * v0, y0 - b * u0 - d * v0);
      ctx.globalAlpha = (color & 0xff) / 255;
      if (plain) ctx.drawImage(tex, sx, sy, sw, sh, 0, 0, sw, sh);
      else ctx.drawImage(tex, 0, 0, sw, sh, 0, 0, sw, sh);
      ctx.restore();
    }
  }

  path(m: Matrix, points: ArrayLike<number>, n: number, closed: boolean, width: number, color: number): void {
    if (n < 2) return;
    const ctx = this.ctx;
    const s = this.scale;
    ctx.setTransform(m[0] * s, m[1] * s, m[2] * s, m[3] * s, m[4] * s, m[5] * s);
    ctx.globalAlpha = 1;
    ctx.beginPath();
    ctx.moveTo(points[0] as number, points[1] as number);
    for (let i = 1; i < n; i++) ctx.lineTo(points[i * 2] as number, points[i * 2 + 1] as number);
    if (closed || width === 0) ctx.closePath();
    if (width === 0) {
      ctx.fillStyle = rgbaToCss(color);
      ctx.fill();
    } else {
      ctx.strokeStyle = rgbaToCss(color);
      ctx.lineWidth = width;
      ctx.lineJoin = "miter";
      ctx.miterLimit = 4;
      ctx.lineCap = "butt";
      ctx.stroke();
    }
  }

  setBlend(mode: BlendMode | "mask"): void {
    this.blendMode = mode;
    this.ctx.globalCompositeOperation = COMPOSITE[mode];
  }

  setClip(rect: ClipRect | null): void {
    const ctx = this.ctx;
    // Canvas clips only shrink, so each change restores to the unclipped state first.
    if (this.clipped) {
      ctx.restore();
      this.clipped = false;
      // restore() also reset imageSmoothingEnabled: forget the cached value so the next draw sets it.
      this.smoothing = undefined;
      this.setBlend(this.blendMode);
    }
    if (!rect) return;
    ctx.save();
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.beginPath();
    ctx.rect(rect.x, rect.y, rect.w, rect.h);
    ctx.clip();
    this.clipped = true;
  }

  end(): void {
    this.setClip(null);
    this.ctx.setTransform(1, 0, 0, 1, 0, 0);
    this.ctx.globalAlpha = 1;
  }

  resize(): void {
    // Canvas resize resets context state; it's reapplied in begin().
    this.smoothing = undefined;
  }

  foreign(run: (raw: RawContext) => void): void {
    // The current destination: the canvas, or a render target's canvas inside `draw.into`.
    const ctx = this.ctx;
    ctx.save();
    run({ kind: "2d", ctx });
    ctx.restore();
  }

  invalidate(src: TextureSource): void {
    this.shades.delete(src);
    if (this.memo?.src === src) this.memo = null;
  }

  dispose(): void {
    this.memo = null;
  }

  setTarget(target: RenderTarget | null, clear: number | null, width: number, _height: number): void {
    this.ctx = target ? (this.surface(target).getContext("2d") as CanvasRenderingContext2D) : this.screen;
    this.target = target;
    // The canvas is in logical units at its backing scale; a target at its pixels per logical unit (1 for `into`).
    this.scale = target ? target.width / width : this.screenScale;
    this.smoothing = undefined;
    this.setBlend(this.blendMode);
    if (target && clear !== null) {
      const ctx = this.ctx;
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.globalAlpha = 1;
      ctx.clearRect(0, 0, target.width, target.height);
      if ((clear & 0xff) !== 0) {
        ctx.fillStyle = rgbaToCss(clear);
        ctx.fillRect(0, 0, target.width, target.height);
      }
    }
  }

  setFilter(css: string): void {
    if (css !== "none" && !canvasFilters()) {
      if (!this.warnedFilter) {
        this.warnedFilter = true;
        console.warn("spryte: this browser's Canvas 2D ignores ctx.filter, so filters draw unfiltered on the fallback");
      }
      return;
    }
    this.ctx.filter = css;
  }

  /** What `drawImage` takes for `src`, or null for a compressed texture, which Canvas 2D can't decode. */
  private drawable(src: TextureSource): CanvasImageSource | null {
    if (src instanceof RenderTarget) return this.surface(src);
    // A lent GL texture: there is none on Canvas 2D.
    if (src instanceof ExternalTexture) return null;
    if (!(src instanceof CompressedTexture)) return src;
    if (!this.warnedCompressed) {
      this.warnedCompressed = true;
      console.warn("spryte: compressed textures need WebGL2; the Canvas 2D fallback skips them, so load a PNG there");
    }
    return null;
  }

  setShader(shader: Shader | null): void {
    if (shader && !this.warnedShader) {
      this.warnedShader = true;
      console.warn("spryte: custom shaders need WebGL2; the Canvas 2D fallback draws without them");
    }
  }

  disposeTarget(target: RenderTarget): void {
    if (target === this.target) throw new Error("spryte: can't dispose a render target while drawing into it");
    const surface = this.surfaces.get(target);
    if (!surface) return;
    // Release the pixels now rather than whenever the canvas is collected.
    surface.width = 0;
    surface.height = 0;
    this.surfaces.delete(target);
  }

  private surface(target: RenderTarget): Surface {
    let surface = this.surfaces.get(target);
    if (!surface) {
      surface =
        typeof OffscreenCanvas !== "undefined" ? new OffscreenCanvas(target.width, target.height) : document.createElement("canvas");
      surface.width = target.width;
      surface.height = target.height;
      this.surfaces.set(target, surface);
    }
    return surface;
  }

  /**
   * The source region with `rgb` multiplied in and mixed toward white by `flash`, alpha kept: the WebGL2
   * shader's `mix(texel * tint, vec3(texel.a), flash)` in straight alpha. Canvas composite modes can't do this
   * exactly on partly transparent pixels, so it's done per pixel and cached (render targets change, so not those).
   */
  private shaded(src: CanvasImageSource, live: boolean, x: number, y: number, w: number, h: number, rgb: number, flash: number): Surface {
    const f = Math.round(Math.min(1, Math.max(0, flash || 0)) * 255);
    // Bulk copies usually repeat the last tint: answer that without building a key.
    const m = this.memo;
    if (!live && m && m.src === src && m.x === x && m.y === y && m.w === w && m.h === h && m.rgb === rgb && m.f === f) return m.out;
    const key = `${x},${y},${w},${h},${rgb},${f}`;
    let cache = live ? undefined : this.shades.get(src);
    const hit = cache?.get(key);
    if (hit && cache) {
      // Least recently used goes first: Map keeps insertion order, so re-inserting marks it as fresh.
      cache.delete(key);
      cache.set(key, hit);
      this.memo = { src, x, y, w, h, rgb, f, out: hit };
      return hit;
    }
    const pw = Math.ceil(w);
    const ph = Math.ceil(h);
    const out: Surface = live ? this.scratchCanvas(pw, ph) : newSurface(pw, ph);
    const octx = out.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (!octx) return out;
    octx.globalCompositeOperation = "copy";
    octx.imageSmoothingEnabled = false;
    octx.drawImage(src, x, y, w, h, 0, 0, w, h);
    const data = octx.getImageData(0, 0, pw, ph);
    const d = data.data;
    const r = (rgb >>> 16) & 0xff;
    const g = (rgb >>> 8) & 0xff;
    const b = rgb & 0xff;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = mixWhite(((d[i] as number) * r) / 255, f);
      d[i + 1] = mixWhite(((d[i + 1] as number) * g) / 255, f);
      d[i + 2] = mixWhite(((d[i + 2] as number) * b) / 255, f);
    }
    octx.putImageData(data, 0, 0);
    if (!live) {
      if (!cache) {
        cache = new Map();
        this.shades.set(src, cache);
      }
      // Animated tints would grow this forever, so the least recently used goes. Clearing everything instead made
      // more than 256 tints miss on nearly every copy (seconds per frame).
      if (cache.size >= SHADE_LIMIT) cache.delete(cache.keys().next().value as string);
      cache.set(key, out);
      this.memo = { src, x, y, w, h, rgb, f, out };
    }
    return out;
  }

  private scratchCanvas(w: number, h: number): HTMLCanvasElement | OffscreenCanvas {
    if (!this.scratch) this.scratch = newSurface(w, h);
    if (this.scratch.width < w) this.scratch.width = w;
    if (this.scratch.height < h) this.scratch.height = h;
    return this.scratch;
  }
}

/** Tinted regions kept per image: enough for continuous colour without unbounded growth. */
const SHADE_LIMIT = 1024;

function newSurface(w: number, h: number): Surface {
  if (typeof OffscreenCanvas !== "undefined") return new OffscreenCanvas(w, h);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  return c;
}

function mixWhite(c: number, f: number): number {
  return Math.round(c + ((255 - c) * f) / 255);
}

let filtersWork: boolean | undefined;

/**
 * Whether Canvas 2D applies `ctx.filter`. Some browsers accept the property and ignore it (Safari before 18), so
 * this draws one red pixel through `grayscale(1)` and reads it back, once.
 */
export function canvasFilters(): boolean {
  if (filtersWork === undefined) {
    const c = typeof OffscreenCanvas === "function" ? new OffscreenCanvas(1, 1) : document.createElement("canvas");
    const g = c.getContext("2d", { willReadFrequently: true }) as CanvasRenderingContext2D | null;
    if (!g) {
      filtersWork = false;
      return false;
    }
    g.filter = "grayscale(1)";
    g.fillStyle = "#f00";
    g.fillRect(0, 0, 1, 1);
    const [r, gr] = g.getImageData(0, 0, 1, 1).data;
    filtersWork = r !== undefined && r === gr;
  }
  return filtersWork;
}

const COMPOSITE: Record<BlendMode | "mask", GlobalCompositeOperation> = {
  normal: "source-over",
  add: "lighter",
  multiply: "multiply",
  screen: "screen",
  erase: "destination-out",
  mask: "destination-in",
};

/** A path point at (`x`, `y`) moved `pad` further from (`cx`, `cy`). */
function grow(ctx: CanvasRenderingContext2D, x: number, y: number, cx: number, cy: number, pad: number, first: boolean): void {
  const len = Math.hypot(x - cx, y - cy) || 1;
  const px = x + ((x - cx) / len) * pad;
  const py = y + ((y - cy) / len) * pad;
  if (first) ctx.moveTo(px, py);
  else ctx.lineTo(px, py);
}
