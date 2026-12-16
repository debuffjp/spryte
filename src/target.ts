/**
 * How a render target stores each pixel. `rgba8` (the default) holds 0 to 1 in 8 bits a channel. `rgba16f` holds
 * half floats, so values can pass 1 (light that adds up, bloom thresholds) and dark gradients don't band. Since 0.13.
 */
export type TargetFormat = "rgba8" | "rgba16f";

/** Options for `draw.createTarget`. */
export interface TargetOptions {
  /**
   * The storage you'd like. `rgba16f` needs WebGL2 with `EXT_color_buffer_float` or `EXT_color_buffer_half_float`;
   * elsewhere (Canvas 2D, older phones) the target falls back to `rgba8`. Read `target.format` for what you got.
   */
  format?: TargetFormat;
  /**
   * Give the target a depth buffer, so `depth()` works while drawing into it with `draw.into` (since 0.18). It
   * lasts one `into()` call: each call starts with it cleared (unless `clear` is null) and drops it at the end.
   * WebGL2 only; Canvas 2D ignores it.
   */
  depth?: "buffer";
  /**
   * Bits of depth per pixel with `depth`: 24 (default, about 4 bytes a pixel on most GPUs) or 16 (2 bytes, 65,536
   * steps over the block's range). Since 0.18.
   */
  depthBits?: 16 | 24;
}

/**
 * An offscreen image you draw into with `draw.into(target, fn)` and then draw like any image:
 * post-processing, cached static layers, minimaps, trails. Size is in pixels.
 *
 * On WebGL2 the contents live on the GPU and are lost if the context is lost: redraw them when
 * `draw.contextLost` turns false again, or redraw every frame.
 */
export class RenderTarget {
  constructor(
    readonly width: number,
    readonly height: number,
    /** The storage this target really has, after any fallback. */
    readonly format: TargetFormat = "rgba8",
    /** @internal Bits of its depth buffer (`depth` option), when it has one. */
    readonly depthBits?: 16 | 24,
  ) {
    if (!(Number.isInteger(width) && Number.isInteger(height) && width > 0 && height > 0))
      throw new Error(`spryte: render target size must be positive whole pixels, got ${width}×${height}`);
  }
}

/**
 * A stand-in image for a GL texture spryte doesn't own, such as a three.js render target's texture on the same
 * context. Give it a texture with `draw.lend(view, texture, width, height)`, then draw it like any image. Its
 * `width` and `height` are the size last lent (0 before). WebGL2 only: the Canvas 2D fallback skips it. Since 0.18.
 */
export class ExternalTexture {
  width = 0;
  height = 0;
}
