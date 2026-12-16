import type { DepthMode } from "./backend.js";
import { withDepth } from "./depth-gl.js";
import type { Draw } from "./draw.js";

export type { DepthMode } from "./backend.js";

/** Options for `depth()`. Since 0.18. */
export interface DepthOptions {
  /** The depths sprites pass, from far to near: larger is nearer. Default [0, 1]. */
  range?: readonly [number, number];
  /**
   * The depth of what draws without one of its own: shapes, lines, text, `mesh`, and sprites that don't pass
   * `depth`. Default: the far end of `range`.
   */
  at?: number;
}

let warned = false;

/**
 * Draw `fn` against a depth buffer, so what's nearer hides what's behind it whatever the call order (since 0.18,
 * ADR 0020). Each sprite's `depth` option places it in `range`, larger nearer; what has no depth of its own sits at
 * `at`. Needs `createRenderer(canvas, { depth: true })`, or inside `draw.into`, a target made with
 * `{ depth: "buffer" }`.
 *
 * - `opaque`: depth tested and written, blending off. Art with no see-through pixels: ground, walls, solid tiles.
 * - `cutout`: as `opaque`, and pixels below half alpha are dropped while the rest draw at full alpha. Pixel art.
 * - `blend`: depth tested but not written, blended as usual. Glass, smoke, soft edges, particles: they don't hide
 *   each other, so draw them in your own back-to-front order.
 *
 * spryte never reorders draws: draw opaque, then cutout, then blend. At equal depth the later call wins, as in
 * painter's order.
 *
 * ```ts
 * import { createRenderer, depth } from "spryte";
 * const draw = createRenderer(canvas, { smooth: false, depth: true });
 * depth(draw, "cutout", { range: [0, 64] }, () => {
 *   for (const t of things) draw.sprite(t.image, t.x, t.y, { depth: t.wx + t.wy });
 * });
 * depth(draw, "blend", { range: [0, 64] }, () => draw.sprite(glass, gx, gy, { depth: gd, alpha: 0.4 }));
 * ```
 *
 * Blocks nest, and the one around comes back after. `draw.sprites` takes `each.depth` per copy, `draw.replay`
 * keeps the depths a layer was recorded with, and a custom shader can set each pixel's depth by defining
 * `highp float depth(highp float d, highp vec2 uv)` (see `Shader`). `mask()` and `filter()` inside a block draw
 * what they wrap in call order, then the result at `at`, tested and not written; `depth()` inside them throws, as
 * it does in shared mode (inside PixiJS or Phaser). GL code from outside (`lines()`, `draw.raw`) draws without
 * depth. On the Canvas 2D fallback `fn` runs in call order, with a warning the first time.
 */
export function depth(draw: Draw, mode: DepthMode, options: DepthOptions, fn: () => void): void {
  const backend = withDepth(draw.backend);
  if (!backend) {
    // Canvas 2D, or recording a layer, where each sprite's depth is recorded with it.
    if (draw.kind === "2d" && !warned && typeof console !== "undefined") {
      warned = true;
      console.warn("spryte: depth() draws in call order on the Canvas 2D fallback");
    }
    fn();
    return;
  }
  if (draw.maskDepth > 0) throw new Error("spryte: depth() can't start inside mask() or filter(); put them inside it instead");
  const [lo, hi] = options.range ?? [0, 1];
  if (!(hi > lo)) throw new Error(`spryte: depth()'s range must run from far to near, low to high: got [${lo}, ${hi}]`);
  const at = options.at ?? lo;
  const outer = draw.dm;
  backend.setDepth(mode, lo, hi, at);
  draw.dm = { mode, lo, hi, at };
  try {
    fn();
  } finally {
    draw.dm = outer;
    if (outer) backend.setDepth(outer.mode, outer.lo, outer.hi, outer.at);
    else backend.setDepth(null, 0, 1, 0);
  }
}
