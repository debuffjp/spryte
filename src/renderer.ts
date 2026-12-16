import type { Backend } from "./backend.js";
import { Draw } from "./draw.js";
import { linearContexts } from "./linear.js";
import { WebGL2Backend } from "./webgl2.js";

export interface RendererOptions {
  /** `auto` (default) uses WebGL2 and falls back to Canvas 2D; `webgl2` throws where it's unavailable. */
  backend?: "auto" | "webgl2" | "2d";
  /** Linear filtering for images by default. Pass false for pixel art. Default true. */
  smooth?: boolean;
  /**
   * Build mip levels for every image on upload, so smooth images drawn well below their size (zoomed-out maps,
   * charts, thumbnails) stay steady instead of shimmering. Costs a third more GPU memory per image and a little
   * upload time. Sprite sheets need a few pixels of padding between frames, or neighbours bleed in at small sizes.
   * WebGL2 only: Canvas 2D ignores it. Pixel-art (`smooth: false`) draws are unaffected. Default false.
   */
  mipmaps?: boolean;
  /**
   * See-through canvas: a clear colour with alpha (such as `"#0000"`) lets the page, or another canvas, show
   * through. For overlays, such as drawing particles over a PixiJS or DOM scene. Default false (opaque, which
   * lets the compositor skip blending).
   */
  transparent?: boolean;
  /**
   * Where ink meets paper. `srgb` (default) mixes the sRGB bytes, as CSS and Canvas 2D do: anti-aliased edges come
   * out dark, so dark-on-light text and shapes look heavier and light-on-dark ones thinner. `linear` mixes in linear
   * light, so swapping the two colours keeps the weight, and glows and soft edges add up like light. It draws into
   * an sRGB framebuffer and copies it to the canvas at `end()`, one extra full-screen pass. Colour images are
   * stored as sRGB; mark data images (MSDF atlases, lookup tables) with `asData` before their first draw. Custom
   * shaders receive linear colours and convert their own colour uniforms with `spryte_toLinear`. WebGL2 only:
   * the Canvas 2D fallback always mixes sRGB. Default `srgb`.
   */
  blendSpace?: "srgb" | "linear";
  /**
   * Give the canvas a depth buffer, for depth tests you set up yourself through `draw.raw`. spryte draws in call
   * order and never reads one, so by default the canvas has none (since 0.18.0; before that every canvas got
   * WebGL's default depth buffer, usually 24 bits, about 4 bytes per pixel that nothing used). WebGL2 only.
   * Default false.
   */
  depth?: boolean;
}

/**
 * A `Draw` for a canvas: WebGL2 when available, otherwise the Canvas 2D fallback, loaded on demand so WebGL2
 * browsers (nearly all) never download it. Frames before the fallback finishes loading draw nothing.
 *
 * The canvas's backing size is yours to set; call `draw.resize(canvas.width, canvas.height)` after changing it.
 * Each frame: `draw.begin(clear, logicalWidth, logicalHeight, backingPixelsPerUnit)`, draw, `draw.end()`.
 * Call `draw.dispose()` when you're done with the canvas.
 */
export function createRenderer(canvas: HTMLCanvasElement, options: RendererOptions = {}): Draw {
  const choice = options.backend ?? "auto";
  if (choice !== "2d") {
    // alpha:false lets the compositor skip blending. No desynchronized: the low-latency path flickers on
    // Windows laptops with two GPUs (seen in shipped games), and the latency it saves is a frame at most.
    // preserveDrawingBuffer:false is fastest; captures render and read in the same task. depth:false unless asked:
    // WebGL's default is a depth buffer, which spryte never reads, and Chrome clears it every frame.
    const linear = options.blendSpace === "linear";
    const gl = canvas.getContext("webgl2", {
      alpha: options.transparent ?? false,
      // Linear mode draws into its own framebuffer, which gets the depth buffer instead.
      depth: !linear && options.depth === true,
      antialias: false,
      premultipliedAlpha: true,
      powerPreference: "high-performance",
    });
    if (gl && linear) linearContexts.set(gl, options.depth === true);
    if (gl) return new Draw(new WebGL2Backend(gl, options.mipmaps), options.smooth ?? true);
    if (choice === "webgl2")
      throw new Error('spryte: WebGL2 is unavailable in this browser (use backend: "auto" to fall back to Canvas 2D)');
  }
  const ctx = canvas.getContext("2d", { alpha: options.transparent ?? false });
  if (!ctx) throw new Error("spryte: no WebGL2 or Canvas 2D context available (is the canvas already using another context type?)");
  const draw = new Draw(pending(ctx), options.smooth ?? true);
  draw.ready = import("./canvas2d.js").then(
    (m) => draw.setBackend(new m.Canvas2DBackend(ctx)),
    (cause) => {
      throw new Error("spryte: the Canvas 2D fallback failed to load", { cause });
    },
  );
  return draw;
}

/**
 * Stands in while the Canvas 2D fallback loads (a few milliseconds, on browsers without WebGL2): draws nothing,
 * but `raw` is already the real context.
 */
function pending(ctx: CanvasRenderingContext2D): Backend {
  const noop = () => {};
  return {
    kind: "2d",
    raw: { kind: "2d", ctx },
    begin: noop,
    quad: noop,
    path: noop,
    mesh: noop,
    quads: noop,
    copies: noop,
    setBlend: noop,
    setClip: noop,
    end: noop,
    resize: noop,
    invalidate: noop,
    setTarget: noop,
    setShader: noop,
    disposeTarget: noop,
    dispose: noop,
  };
}
