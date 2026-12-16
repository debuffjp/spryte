/** 2D affine matrix `[a, b, c, d, e, f]`: x' = a·x + c·y + e, y' = b·x + d·y + f (Canvas order). */
export type Matrix = [number, number, number, number, number, number];

/**
 * The nearest whole pixel, halves rounding up. It matches `Math.round` except for -0 and 0.49999999999999994, and V8
 * runs it about twice as fast, which shows on the per-sprite path. The shaders snap with the same rule.
 */
export function pixel(v: number): number {
  return Math.floor(v + 0.5);
}

/**
 * How drawing combines with what's underneath. `add` brightens (glows, fire), `multiply` darkens (shadows,
 * tinted lighting), `screen` lightens softly, and `erase` cuts alpha out of what's there (holes in a render
 * target, masks). On a see-through target `multiply` follows the GPU formula, which hides drawing over fully
 * transparent pixels where Canvas 2D shows it.
 */
export type BlendMode = "normal" | "add" | "multiply" | "screen" | "erase";

/**
 * How drawing inside `depth()` meets the depth buffer (since 0.18). `opaque` writes depth with blending off,
 * `cutout` also drops pixels below half alpha and draws the rest at full alpha, `blend` tests depth without
 * writing it and blends as usual.
 */
export type DepthMode = "opaque" | "cutout" | "blend";

/** @internal A `depth()` block: its mode, its range and the depth of what draws without one of its own. */
export interface DepthBlock {
  mode: DepthMode;
  lo: number;
  hi: number;
  at: number;
}

export interface ClipRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** Raw access for advanced users. The backends are not interchangeable at this level. */
export type RawContext = { kind: "webgl2"; gl: WebGL2RenderingContext } | { kind: "2d"; ctx: CanvasRenderingContext2D };

import type { CopySpec } from "./copies.js";
import type { Frame, SpriteDrawOptions } from "./draw.js";
import type { CompressedFormat, CompressedTexture } from "./ktx2.js";
import type { Layer } from "./layer.js";
import type { Shader } from "./shader.js";
import type { ShapeBuffer } from "./shapes.js";
import type { ExternalTexture, RenderTarget, TargetFormat } from "./target.js";

/** Image sources the renderer can draw. Textures are cached per source object. */
export type TextureSource =
  | HTMLImageElement
  | HTMLCanvasElement
  | OffscreenCanvas
  | ImageBitmap
  | RenderTarget
  | CompressedTexture
  | ExternalTexture;

/**
 * What `Backend.external` hands the code it runs.
 * @internal
 */
export interface ExternalContext {
  /** The destination's logical size, for mapping logical units to clip space. */
  width: number;
  height: number;
  /** Changes when the context is restored after a loss: GL objects made before then are gone. */
  generation: number;
  /** Compile and link a program with spryte's shader prelude (`spryte_toLinear`). */
  link(vertex: string, fragment: string, label: string): WebGLProgram;
  /** Call `free` when the renderer is disposed. */
  release(free: () => void): void;
}

/**
 * What a rendering backend implements. Everything is expressed as quads: a transform that maps the
 * unit square onto logical space, an optional source rectangle, and an RGBA colour (tint).
 * @internal
 */
export interface Backend {
  readonly kind: "webgl2" | "2d";
  readonly raw: RawContext;
  /** True while the GPU context is lost, where that can happen (WebGL2). */
  readonly contextLost?: boolean;
  /** Whether render targets can use `format`. Missing means only `rgba8`. */
  supportsTarget?(format: TargetFormat): boolean;
  /** GPU draw calls submitted so far this frame, where the backend batches (WebGL2). */
  readonly drawCalls?: number;
  /** Compression families the GPU decodes. WebGL2 only. */
  readonly compressedFormats?: ReadonlySet<CompressedFormat>;
  /** Begin a frame: clear to `clear` (0xRRGGBBAA; null keeps what's there) at the given logical size and backing scale. */
  begin(clear: number | null, width: number, height: number, scale: number): void;
  /**
   * Draw the unit square transformed by `m`. `src` null draws solid `color`.
   * `sx, sy, sw, sh` is the source rect in source pixels (ignored when `src` is null). `flash` (0..1) mixes the texture toward white.
   * `smooth` selects linear filtering for this source.
   */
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
  ): void;
  /**
   * Many copies of one quad: `t` maps the unit square for a copy at (0, 0); copy i is moved by
   * (positions[2i], positions[2i+1]) through `m`'s linear part. `snap` rounds each copy to whole pixels.
   */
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
  ): void;
  /**
   * `draw.sprite` for backends that do the transform algebra themselves: frame `f` at `x, y` under `m`, with `o`'s
   * origin, scale, flips, rotation and flash, in colour `color`. `ver` changes whenever `m` does, so a backend can
   * tell the transform is unchanged without comparing it. Unrotated pixel art (`smooth` false) must land on whole
   * pixels, as `Draw` rounds it for `quad`. Without it, `Draw` calls `quad`.
   */
  sprite?(ver: number, m: Matrix, f: Frame, x: number, y: number, o: SpriteDrawOptions, color: number, smooth: boolean): void;
  /**
   * Draw a recorded layer under `m`, matching what drawing its sprites one by one would put on screen. Return
   * false to have `Draw` do exactly that instead (the layer holds something this backend can't replay).
   */
  replay?(layer: Layer, m: Matrix): boolean;
  /** Copies of one frame with per-copy scale, rotation or colour (`draw.sprites` with `each`). */
  copies(spec: CopySpec): void;
  /**
   * Run GL code that lives outside the backend (`lines()`), so apps that don't import it don't bundle it. Queued
   * drawing is submitted first and the backend's own program and vertex array are bound again after. WebGL2 only.
   */
  external?(run: (gl: WebGL2RenderingContext, at: ExternalContext) => void): void;
  /**
   * `draw.external`: submit queued drawing, run `run` with the raw context, then restore the state the backend
   * assumes between draws. Missing means `run` is called with nothing to submit or restore.
   */
  foreign?(run: (raw: RawContext) => void): void;
  /**
   * Fill (`width` 0) or stroke a path of `n` points (x0, y0, x1, y1, …) in the units `m` maps to logical space.
   * `aa` is one device pixel in those units, for edge antialiasing where the backend does its own. The
   * tessellator comes from the shape functions, so it's only in apps that draw shapes.
   */
  path(
    m: Matrix,
    points: ArrayLike<number>,
    n: number,
    closed: boolean,
    width: number,
    color: number,
    aa: number,
    tessellator: new () => ShapeBuffer,
  ): void;
  /**
   * Indexed triangles textured from `src`: `xy` holds `x, y` pairs in the units `m` maps to logical space, `uv`
   * matching pairs in source pixels from (`sx`, `sy`), and `indices` (null: 0, 1, 2, …) the first `icount`
   * vertex numbers, three per triangle. `sw, sh` is the frame's size. The triangle buffer comes from the shape
   * functions, like `path`'s tessellator.
   */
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
    triangles: new () => ShapeBuffer,
  ): void;
  /** `mask` (internal, for `mask()`) keeps what's there in proportion to the source's alpha. */
  setBlend(mode: BlendMode | "mask"): void;
  /**
   * Send drawing to `target` (null: the canvas). `clear` (0xRRGGBBAA) clears it first; null keeps what's there.
   * `width, height` are the logical size of the destination: the canvas's logical size, or for a target its pixel
   * size (`into`) or the canvas's logical size again (`mask`, whose targets match the canvas's backing pixels).
   */
  setTarget(target: RenderTarget | null, clear: number | null, width: number, height: number): void;
  /** Draw subsequent quads with a custom fragment effect (null: the default). */
  setShader(shader: Shader | null): void;
  /** @internal Depth for what follows (`depth()` installs it): see `DepthBackend.setDepth`. WebGL2 only. */
  setDepth?(mode: DepthMode | null, lo: number, hi: number, at: number): void;
  /** Canvas 2D only: a CSS filter (`"none"` to clear) for subsequent draws. Its presence selects CSS filters in `filter()`. */
  setFilter?(css: string): void;
  /** Free a target's GPU or canvas storage. */
  disposeTarget(target: RenderTarget): void;
  /** Restrict drawing to a rectangle in backing-store pixels (top-left origin), or remove the clip. */
  setClip(rect: ClipRect | null): void;
  /** Submit everything queued this frame. */
  end(): void;
  resize(backingWidth: number, backingHeight: number): void;
  /** Drop cached GPU data for a source whose pixels changed. */
  invalidate(src: TextureSource): void;
  /** Draw `key` from a texture spryte didn't create (top row first), which it samples but never uploads to or deletes. */
  lend?(key: TextureSource, tex: WebGLTexture, w: number, h: number, flipY: boolean): void;
  /**
   * Copy `w × h` pixels of `from` into `dst` at (`x`, `y`), where `dst` (a canvas this backend may hold as a
   * texture) has already been updated the same way. Lets a texture atlas upload one new region instead of
   * re-uploading the whole image. Backends that draw straight from the canvas don't need it.
   */
  update?(dst: TextureSource, x: number, y: number, from: HTMLCanvasElement | OffscreenCanvas, w: number, h: number): void;
  dispose(): void;
}
