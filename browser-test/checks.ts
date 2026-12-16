// Pixel checks that need a real GPU. Each check draws the same scene two ways and compares every pixel.

import { canvasFilters } from "../src/canvas2d.js";
import {
  asData,
  BitmapFont,
  blur,
  brightness,
  contrast,
  createRenderer,
  createSharedRenderer,
  type Draw,
  depth,
  ExternalTexture,
  type Filter,
  type Frame,
  filter,
  gpuTimer,
  grayscale,
  hueRotate,
  invert,
  lines,
  mask,
  mesh,
  nineSlice,
  polygon,
  polyline,
  type RendererOptions,
  ring,
  roundRect,
  Shader,
  saturate,
  sepia,
  tiled,
} from "../src/index.js";

const W = 160;
const H = 120;

function art(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = 8;
  c.height = 6;
  const g = c.getContext("2d") as CanvasRenderingContext2D;
  g.fillStyle = "#cffb2d";
  g.fillRect(0, 0, 8, 6);
  g.fillStyle = "#e23";
  g.fillRect(1, 1, 3, 2);
  g.fillStyle = "rgba(0,0,255,0.5)";
  g.fillRect(5, 3, 3, 3);
  return c;
}

async function render(scene: (draw: Draw) => void, backend: "webgl2" | "2d" = "webgl2", scale = 2): Promise<Uint8Array> {
  // A fresh canvas each time: a canvas can only ever have one context type.
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const draw = createRenderer(canvas, { backend, smooth: false });
  await draw.ready;
  draw.resize(W, H);
  draw.begin("#102030", W / scale, H / scale, scale);
  scene(draw);
  draw.end();
  const raw = draw.raw;
  let out: Uint8Array;
  if (raw.kind === "webgl2") {
    out = new Uint8Array(W * H * 4);
    raw.gl.readPixels(0, 0, W, H, raw.gl.RGBA, raw.gl.UNSIGNED_BYTE, out);
    // readPixels is bottom row first; flip so both backends compare top-down.
    const row = W * 4;
    const flipped = new Uint8Array(out.length);
    for (let y = 0; y < H; y++) flipped.set(out.subarray((H - 1 - y) * row, (H - y) * row), y * row);
    out = flipped;
  } else out = new Uint8Array(raw.ctx.getImageData(0, 0, W, H).data.buffer);
  draw.dispose();
  // Release the GPU context now: Chrome caps live WebGL contexts, and past the cap it won't restore lost ones.
  if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
  return out;
}

/** readPixels rows are bottom first: flip them to compare with `render`. */
function flipRows(out: Uint8Array): Uint8Array {
  const row = W * 4;
  const flipped = new Uint8Array(out.length);
  for (let y = 0; y < H; y++) flipped.set(out.subarray((H - 1 - y) * row, (H - y) * row), y * row);
  return flipped;
}

function diff(a: Uint8Array, b: Uint8Array): number {
  let n = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i] !== b[i] || a[i + 1] !== b[i + 1] || a[i + 2] !== b[i + 2] || a[i + 3] !== b[i + 3]) n++;
  return n;
}

const img = art();
const pos = new Float32Array(40);
for (let i = 0; i < 20; i++) {
  pos[i * 2] = 4 + ((i * 13.37) % 70);
  pos[i * 2 + 1] = 3 + ((i * 7.71) % 52);
}
const cases: [string, Parameters<Draw["sprite"]>[3]][] = [
  ["plain (pixel snapped)", {}],
  ["tint, alpha, flash", { tint: "#88f", alpha: 0.6, flash: 0.3 }],
  ["rotated and scaled", { rotation: 0.7, scaleX: 1.5, scaleY: 0.75 }],
  ["smooth, flipped, origin", { smooth: true, flipX: true, origin: [0, 1] }],
];
const results: { name: string; differing: number; nonBackground: number }[] = [];
const record = (name: string, a: Uint8Array, b: Uint8Array) => {
  let nonBackground = 0;
  for (let i = 0; i < a.length; i += 4) if (a[i] !== 0x10 || a[i + 1] !== 0x20) nonBackground++;
  results.push({ name, differing: diff(a, b), nonBackground });
};

// Bitmap text must match rounding the final translation before scaling, including measure-based layout.
{
  const font = new BitmapFont({ frames: [{ image: img, x: 0, y: 0, w: 8, h: 6 }], chars: "a", widths: 8 });
  for (const backend of ["webgl2", "2d"] as const) {
    for (const scale of [1, 2]) {
      for (const align of ["left", "center", "right"] as const) {
        const scene = (rounded: boolean) => (draw: Draw) => {
          const tx = align === "left" ? (79 - draw.measure("aa", font).w * 2) / 2 : 0.5;
          draw.translate(rounded ? Math.round(tx) : tx, rounded ? 4 : 3.5);
          draw.scale(2);
          draw.text("aa\na", align === "left" ? 0 : 30, 12, { font, align, baseline: "middle" });
        };
        record(
          `bitmap text ${align}, scale ${scale} (${backend})`,
          await render(scene(false), backend, scale),
          await render(scene(true), backend, scale),
        );
      }
    }
  }
}

for (const [name, o] of cases) {
  const scene = (bulk: boolean) => (draw: Draw) => {
    draw.translate(2.5, 1);
    draw.rect(0, 0, 10, 10, "#fff");
    if (bulk) draw.sprites(img, pos, 20, o);
    else for (let i = 0; i < 20; i++) draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number, o);
    draw.rect(70, 50, 10, 10, "#f0f"); // drawn after: order must hold
  };
  record(`sprites() == sprite() loop: ${name}`, await render(scene(false)), await render(scene(true)));
}

// Render targets: a scene drawn into a target, then the target drawn 1:1, must match drawing it directly.
const busy = (draw: Draw) => {
  draw.rect(5, 5, 60, 30, "#ff000080");
  for (let i = 0; i < 20; i++)
    draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number, { rotation: i * 0.3, tint: i % 2 ? "#8f8" : "#fff" });
  draw.clip(20, 20, 50, 40, () => draw.circle(40, 40, 30, "#36f"));
  draw.blend("add");
  draw.sprites(img, pos, 10, { alpha: 0.5 });
  draw.blend("normal");
};
for (const backend of ["webgl2", "2d"] as const) {
  const direct = await render(busy, backend, 1);
  const viaTarget = await render(
    (draw) => {
      const t = draw.createTarget(W, H);
      draw.into(t, () => busy(draw), "#102030");
      draw.sprite(t, 0, 0, { origin: [0, 0] });
      draw.disposeTarget(t);
    },
    backend,
    1,
  );
  record(`render target == direct (${backend})`, direct, viaTarget);
  // Drawing after into() continues on the canvas with the outer state intact.
  const after = await render(
    (draw) => {
      draw.translate(10, 0);
      draw.clip(0, 0, 80, 120, () => {
        const t = draw.createTarget(4, 4);
        draw.into(t, () => draw.rect(0, 0, 4, 4, "#fff"));
        busy(draw);
      });
    },
    backend,
    1,
  );
  const reference = await render(
    (draw) => {
      draw.translate(10, 0);
      draw.clip(0, 0, 80, 120, () => busy(draw));
    },
    backend,
    1,
  );
  record(`into() restores transform and clip (${backend})`, reference, after);
}
// Per-copy scale, rotation and colour: sprites(…, each) must match a sprite() loop given the same values.
{
  const n = 20;
  const scale = Float32Array.from({ length: n }, (_, i) => 0.5 + (i % 4) * 0.5);
  const rotation = Float32Array.from({ length: n }, (_, i) => i * 0.37);
  const color = Uint32Array.from({ length: n }, (_, i) => [0xffffffff, 0xff8080ff, 0x80ff80c0, 0x8080ff80][i % 4] as number);
  const hex = (c: number) => `#${c.toString(16).padStart(8, "0")}`;
  // Copy 0 has rotation 0 at a half-pixel position, so it also checks per-copy pixel snapping.
  // Rotated copies: sprite() takes cos/sin on the CPU, sprites() in the shader. A GPU's sin/cos can differ from
  // Math's in the last bits (SwiftShader does), flipping a few edge pixels, so WebGL2 allows 8 of ~4,000–7,000.
  // Canvas 2D gets the same values on both paths and stays exact, which still catches real bugs (a snapping
  // bug showed on both backends).
  const ROTATED_EDGE = 8;
  const variants: [string, { scale?: Float32Array; rotation?: Float32Array; color?: Uint32Array }, number][] = [
    ["scale + colour (snapped)", { scale, color }, 0],
    ["scale + rotation + colour", { scale, rotation, color }, 0],
    ["rotation only", { rotation }, 0],
  ];
  for (const backend of ["webgl2", "2d"] as const)
    for (const [name, each, exact] of variants) {
      const tolerance = backend === "webgl2" && each.rotation ? Math.max(exact, ROTATED_EDGE) : exact;
      const loop = await render((draw) => {
        for (let i = 0; i < n; i++)
          draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number, {
            scaleX: each.scale ? (each.scale[i] as number) : 1,
            scaleY: each.scale ? (each.scale[i] as number) : 1,
            rotation: each.rotation ? (each.rotation[i] as number) : 0,
            tint: each.color ? hex(each.color[i] as number) : "#fff",
          });
      }, backend);
      const bulk = await render((draw) => draw.sprites(img, pos, n, {}, each), backend);
      const differing = diff(loop, bulk);
      let drawn = 0;
      for (let i = 0; i < loop.length; i += 4) if (loop[i] !== 0x10 || loop[i + 1] !== 0x20) drawn++;
      results.push({
        name: `sprites(each) == sprite() loop: ${name} (${backend}, ${differing} px differ, tolerance ${tolerance})`,
        differing: differing <= tolerance ? 0 : differing,
        nonBackground: drawn,
      });
    }
}

// lines() must match a line() loop given the same values, under a transform and draw.alpha, keeping draw order.
// WebGL2 turns each line into a quad in the shader in float32, line() in float64 on the CPU, so a few edge
// pixels may flip, as for rotated sprites. Canvas 2D runs the line() loop itself and must be exact.
{
  const n = 24;
  const segs = new Float32Array(n * 4);
  for (let i = 0; i < n; i++) {
    const a = i * 0.61;
    segs.set(
      [30 + Math.cos(a) * 4, 28 + Math.sin(a) * 4, 30 + Math.cos(a) * (12 + (i % 5) * 4), 28 + Math.sin(a) * (12 + (i % 5) * 4)],
      i * 4,
    );
  }
  segs.set([4, 4, 70, 4], 0); // horizontal hairline
  segs.set([70, 4, 70, 50], 4); // vertical
  segs.set([10, 50, 10, 50], 8); // zero length: draws nothing
  const width = Float32Array.from({ length: n }, (_, i) => 0.5 + (i % 4) * 1.25);
  const color = Uint32Array.from({ length: n }, (_, i) => [0xffffffff, 0xff8080ff, 0x80ff80c0, 0x8080ff80][i % 4] as number);
  const hex = (c: number) => `#${c.toString(16).padStart(8, "0")}`;
  const variants: [string, { width?: Float32Array; color?: Uint32Array }][] = [
    ["shared width and colour", {}],
    ["per-line width + colour", { width, color }],
  ];
  for (const backend of ["webgl2", "2d"] as const)
    for (const [name, each] of variants) {
      const scene = (bulk: boolean) => (draw: Draw) => {
        draw.translate(4.5, 2);
        draw.rotate(0.05);
        draw.scale(1.1, 0.9);
        draw.alpha = 0.8;
        draw.rect(0, 0, 10, 10, "#fff");
        if (bulk) lines(draw, segs, n, { width: 1.5, color: "#ffd", alpha: 0.9 }, each);
        else {
          // The colour lines() resolves: "#ffd" with alpha 0.9 × draw.alpha 0.8, times each line's per channel.
          const shared = (0xffffdd00 | Math.round(255 * 0.9 * 0.8)) >>> 0;
          const ch = (rgba: number, shift: number) => Math.round((((shared >>> shift) & 0xff) * ((rgba >>> shift) & 0xff)) / 255);
          draw.alpha = 1;
          for (let i = 0; i < n; i++) {
            const s = i * 4;
            const rgba = each.color ? (each.color[i] as number) : 0xffffffff;
            const mixed = ((ch(rgba, 24) << 24) | (ch(rgba, 16) << 16) | (ch(rgba, 8) << 8) | ch(rgba, 0)) >>> 0;
            draw.line(
              segs[s] as number,
              segs[s + 1] as number,
              segs[s + 2] as number,
              segs[s + 3] as number,
              1.5 * (each.width ? (each.width[i] as number) : 1),
              hex(mixed),
            );
          }
          draw.alpha = 0.8;
        }
        draw.rect(60, 40, 10, 10, "#f0f"); // drawn after: order must hold
      };
      const loop = await render(scene(false), backend);
      const bulk = await render(scene(true), backend);
      const tolerance = backend === "webgl2" ? 12 : 0;
      const differing = diff(loop, bulk);
      let drawn = 0;
      for (let i = 0; i < loop.length; i += 4) if (loop[i] !== 0x10 || loop[i + 1] !== 0x20) drawn++;
      results.push({
        name: `lines() == line() loop: ${name} (${backend}, ${differing} px differ, tolerance ${tolerance})`,
        differing: differing <= tolerance ? 0 : differing,
        nonBackground: drawn,
      });
    }
}

// Per-copy frame: sprites(frames, …, { frame }) must match a sprite() loop over the same frames. Frames of
// different sizes on one image take the instanced path; a frame on a second image forces one quad per copy.
{
  const n = 20;
  const other = art();
  const sub = (image: HTMLCanvasElement, x: number, y: number, w: number, h: number) => ({ image, x, y, w, h });
  const onOne = [sub(img, 0, 0, 8, 6), sub(img, 1, 1, 3, 2), sub(img, 4, 0, 4, 6)];
  const mixed = [...onOne, sub(other, 0, 3, 8, 3)];
  const scale = Float32Array.from({ length: n }, (_, i) => 1 + (i % 3));
  for (const backend of ["webgl2", "2d"] as const)
    for (const [name, frames, withScale] of [
      ["one image", onOne, false],
      ["one image + scale", onOne, true],
      ["across images", mixed, false],
    ] as const) {
      const index = Uint8Array.from({ length: n }, (_, i) => i % frames.length);
      const each = withScale ? { frame: index, scale } : { frame: index };
      const loop = await render((draw) => {
        for (let i = 0; i < n; i++) {
          const k = withScale ? (scale[i] as number) : 1;
          draw.sprite(frames[index[i] as number] as Frame, pos[i * 2] as number, pos[i * 2 + 1] as number, { scaleX: k, scaleY: k });
        }
      }, backend);
      const bulk = await render((draw) => draw.sprites(frames, pos, n, {}, each), backend);
      record(`sprites(each.frame) == sprite() loop: ${name} (${backend})`, loop, bulk);
    }
}

// Interleaved records (each.stride): must match the same values passed as separate arrays, on both backends.
{
  const n = 20;
  const frames = [
    { image: img, x: 0, y: 0, w: 8, h: 6 },
    { image: img, x: 1, y: 1, w: 3, h: 2 },
  ];
  const scale = Float32Array.from({ length: n }, (_, i) => 0.5 + (i % 4) * 0.5);
  const rotation = Float32Array.from({ length: n }, (_, i) => (i % 3) * 0.4);
  const color = Uint32Array.from({ length: n }, (_, i) => [0xffffffff, 0xff8080ff, 0x80ff80c0, 0x8080ff80][i % 4] as number);
  const frame = Float32Array.from({ length: n }, (_, i) => i % 2);
  // [pad, x, y, scale, rotation, colour bits, frame, pad]: offsets that don't start at 0 and a stride wider than used.
  const stride = 8;
  const data = new Float32Array(n * stride);
  const bits = new Uint32Array(data.buffer);
  for (let i = 0; i < n; i++) {
    const o = i * stride;
    data[o] = -1;
    data[o + 1] = pos[i * 2] as number;
    data[o + 2] = pos[i * 2 + 1] as number;
    data[o + 3] = scale[i] as number;
    data[o + 4] = rotation[i] as number;
    bits[o + 5] = color[i] as number;
    data[o + 6] = frame[i] as number;
    data[o + 7] = -1;
  }
  for (const backend of ["webgl2", "2d"] as const) {
    const plain = await render((draw) => draw.sprites(img, pos, n), backend);
    const plainStrided = await render((draw) => draw.sprites(img, data, n, {}, { stride, position: 1 }), backend);
    record(`sprites(each.stride) == x, y pairs: position only (${backend})`, plain, plainStrided);
    const arrays = await render((draw) => draw.sprites(frames, pos, n, {}, { scale, rotation, color, frame }), backend);
    const strided = await render(
      (draw) => draw.sprites(frames, data, n, {}, { stride, position: 1, scale: 3, rotation: 4, color: 5, frame: 6 }),
      backend,
    );
    record(`sprites(each.stride) == separate arrays: scale, rotation, colour, frame (${backend})`, arrays, strided);
  }
}

// A custom shader on sprites() keeps the instanced path and must match the same shader on a sprite() loop.
{
  const n = 20;
  const scale = Float32Array.from({ length: n }, (_, i) => 1 + (i % 3) * 0.5);
  const color = Uint32Array.from({ length: n }, (_, i) => [0xffffffff, 0xff8080ff, 0x80ff80c0][i % 3] as number);
  const hex = (c: number) => `#${c.toString(16).padStart(8, "0")}`;
  const swap = `vec4 effect(vec4 color, vec2 uv) { vec4 t = source(uv) * color; return vec4(t.b, t.r, t.g, t.a); }`;
  const loop = await render((draw) => {
    const s = draw.createShader(swap);
    draw.withShader(s, () => {
      for (let i = 0; i < n; i++)
        draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number, {
          scaleX: scale[i] as number,
          scaleY: scale[i] as number,
          tint: hex(color[i] as number),
          flash: 0.25,
        });
    });
  });
  const bulk = await render((draw) => {
    const s = draw.createShader(swap);
    draw.withShader(s, () => draw.sprites(img, pos, n, { flash: 0.25 }, { scale, color }));
  });
  record("withShader + sprites(each) == withShader + sprite() loop (webgl2)", loop, bulk);
  const plainLoop = await render((draw) => {
    const s = draw.createShader(swap);
    draw.withShader(s, () => {
      for (let i = 0; i < n; i++) draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number);
    });
  });
  const plainBulk = await render((draw) => {
    const s = draw.createShader(swap);
    draw.withShader(s, () => draw.sprites(img, pos, n));
  });
  record("withShader + sprites() == withShader + sprite() loop (webgl2)", plainLoop, plainBulk);
}

// Custom shaders.
const pixelAt = (px: Uint8Array, x: number, y: number) => Array.from(px.subarray((y * W + x) * 4, (y * W + x) * 4 + 4));
const check = (name: string, pass: boolean, detail: string) =>
  results.push({ name: `${name}: ${detail}`, differing: pass ? 0 : 1, nonBackground: 1000 });

// gpuTimer on a real GPU: a positive time once results arrive, or unsupported with no number at all.
{
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const draw = createRenderer(canvas, { backend: "webgl2" });
  await draw.ready;
  const gpu = gpuTimer(draw);
  const pos = Float32Array.from({ length: 20_000 }, (_, i) => (i % 2 ? (i * 7) % H : (i * 13) % W));
  for (let f = 0; f < 30 && (gpu.ms === undefined || f < 6); f++) {
    gpu.begin();
    draw.begin("#000", W, H, 1);
    draw.sprites(img, pos);
    draw.end();
    gpu.end();
    // Results are only available after control returns to the event loop.
    await new Promise((r) => setTimeout(r, 16));
  }
  const ms = gpu.ms;
  check(
    "gpuTimer reports GPU time or nothing",
    gpu.supported ? ms !== undefined && Number.isFinite(ms) && ms > 0 : ms === undefined,
    gpu.supported ? `${ms?.toFixed(3)} ms` : "unsupported here (no EXT_disjoint_timer_query_webgl2)",
  );
  gpu.dispose();
  draw.dispose();
  (draw.raw as { gl: WebGL2RenderingContext }).gl.getExtension("WEBGL_lose_context")?.loseContext();
}

// An index past the end of the frames throws with a message rather than a TypeError deep in a backend.
for (const backend of ["webgl2", "2d"] as const) {
  let message = "";
  try {
    await render((draw) => draw.sprites([{ image: img, x: 0, y: 0, w: 8, h: 6 }], pos, 2, {}, { frame: Uint8Array.of(0, 3) }), backend);
  } catch (e) {
    message = String(e);
  }
  check(`sprites(each.frame) out of range throws (${backend})`, message.includes("each.frame[1] is 3"), message);
}
{
  const identity = (draw: Draw) => draw.createShader(`vec4 effect(vec4 color, vec2 uv) { return source(uv) * color; }`);
  const scene = (draw: Draw) => {
    busy(draw);
    for (let i = 0; i < 5; i++) draw.sprite(img, 10 + i * 12, 50, { flash: i / 4, alpha: 0.8 });
  };
  const plain = await render(scene, "webgl2", 1);
  const shaded = await render((draw) => draw.withShader(identity(draw), () => scene(draw)), "webgl2", 1);
  record("identity shader == no shader (incl. sprites(), flash, clip, blend)", plain, shaded);

  const green = await render(
    (draw) => {
      const s = draw.createShader(`vec4 effect(vec4 color, vec2 uv) { return vec4(0.0, 1.0, 0.0, 1.0); }`);
      draw.withShader(s, () => draw.rect(10, 10, 20, 20, "#f00"));
      draw.rect(40, 10, 20, 20, "#f00");
    },
    "webgl2",
    1,
  );
  check(
    "shader output reaches the screen and stops at the scope's end",
    pixelAt(green, 15, 15).join() === "0,255,0,255" && pixelAt(green, 45, 15).join() === "255,0,0,255",
    `${pixelAt(green, 15, 15)} / ${pixelAt(green, 45, 15)}`,
  );

  const uni = await render(
    (draw) => {
      const s = draw.createShader(`uniform vec3 tint; vec4 effect(vec4 color, vec2 uv) { return vec4(tint, 1.0); }`);
      draw.withShader(s, () => {
        s.set("tint", [1, 0, 0]);
        draw.rect(10, 10, 20, 20, "#fff");
        s.set("tint", [0, 0, 1]);
        draw.rect(40, 10, 20, 20, "#fff");
      });
    },
    "webgl2",
    1,
  );
  check(
    "uniform changes apply only to later draws",
    pixelAt(uni, 15, 15).join() === "255,0,0,255" && pixelAt(uni, 45, 15).join() === "0,0,255,255",
    `${pixelAt(uni, 15, 15)} / ${pixelAt(uni, 45, 15)}`,
  );

  let message = "";
  await render(
    (draw) => {
      const bad = draw.createShader(`uniform float t;
vec4 effect(vec4 color, vec2 uv) {
  return nope(uv);
}`);
      try {
        draw.withShader(bad, () => draw.rect(0, 0, 1, 1, "#fff"));
      } catch (e) {
        message = String(e);
      }
    },
    "webgl2",
    1,
  );
  check(
    "compile errors name the user's line",
    /custom shader failed to compile/.test(message) && /0?:?3:/.test(message),
    JSON.stringify(message.slice(0, 120)),
  );

  const inTarget = await render(
    (draw) => {
      const s = draw.createShader(`vec4 effect(vec4 color, vec2 uv) { return vec4(0.0, 1.0, 0.0, 1.0); }`);
      const t = draw.createTarget(W, H);
      draw.into(t, () => draw.withShader(s, () => draw.rect(10, 10, 20, 20, "#f00")));
      draw.sprite(t, 0, 0, { origin: [0, 0] });
      draw.rect(40, 10, 20, 20, "#f00");
    },
    "webgl2",
    1,
  );
  check(
    "shaders work inside render targets",
    pixelAt(inTarget, 15, 15).join() === "0,255,0,255" && pixelAt(inTarget, 45, 15).join() === "255,0,0,255",
    `${pixelAt(inTarget, 15, 15)} / ${pixelAt(inTarget, 45, 15)}`,
  );

  // frameUv() runs (0, 0) to (1, 1) across a rect and across a target drawn as a sprite; a target's uv runs bottom to top.
  const position = `vec4 effect(vec4 color, vec2 uv) { return vec4(frameUv(), 0.0, 1.0); }`;
  const texture = `vec4 effect(vec4 color, vec2 uv) { return vec4(uv, 0.0, 1.0); }`;
  const corners = (px: Uint8Array) => [pixelAt(px, 0, 0), pixelAt(px, W - 1, H - 1)].map((p) => [p[0], p[1]]);
  const across = (px: Uint8Array) => {
    const [tl, br] = corners(px) as [number[], number[]];
    return Math.max(...tl) < 4 && Math.min(...br) > 251;
  };
  const viaTarget = (source: string) => (draw: Draw) => {
    const t = draw.createTarget(W, H);
    draw.into(t, () => draw.rect(0, 0, W, H, "#fff"));
    draw.withShader(draw.createShader(source), () => draw.sprite(t, 0, 0, { origin: [0, 0] }));
  };
  const rectPos = await render((draw) => draw.withShader(draw.createShader(position), () => draw.rect(0, 0, W, H, "#fff")), "webgl2", 1);
  const targetPos = await render(viaTarget(position), "webgl2", 1);
  const targetUv = await render(viaTarget(texture), "webgl2", 1);
  check(
    "frameUv() covers a rect and a target (0, 0) to (1, 1); a target's uv.y runs bottom to top",
    across(rectPos) && across(targetPos) && pixelAt(targetUv, 0, 0)[1] > 251 && pixelAt(targetUv, 0, H - 1)[1] < 4,
    JSON.stringify([corners(rectPos), corners(targetPos), corners(targetUv)]),
  );

  // The documented full-screen vignette: a rect over the view, no render target.
  const vignette = await render(
    (draw) => {
      draw.rect(0, 0, W, H, "#fff");
      const s = draw.createShader(`
        uniform float strength;
        vec4 effect(vec4 color, vec2 uv) {
          float d = distance(frameUv(), vec2(0.5));
          return color * clamp(d * strength, 0.0, 1.0);
        }
      `);
      s.set("strength", 1.2);
      draw.withShader(s, () => draw.rect(0, 0, W, H, "#000"));
    },
    "webgl2",
    1,
  );
  const centre = pixelAt(vignette, W / 2, H / 2)[0] as number;
  const corner = pixelAt(vignette, 0, 0)[0] as number;
  check("a rect inside withShader darkens the edges and not the centre (vignette)", centre > 250 && corner < 60, `${centre} / ${corner}`);

  // Vector shapes draw without the custom effect.
  const shapes = await render(
    (draw) => {
      const s = draw.createShader(`vec4 effect(vec4 color, vec2 uv) { return vec4(0.0, 1.0, 0.0, 1.0); }`);
      draw.withShader(s, () => {
        roundRect(draw, 10, 10, 20, 20, 4, "#f00");
        polygon(draw, [40, 10, 60, 10, 60, 30, 40, 30], "#f00");
      });
    },
    "webgl2",
    1,
  );
  check(
    "vector shapes inside withShader draw without the effect",
    pixelAt(shapes, 20, 20).join() === "255,0,0,255" && pixelAt(shapes, 50, 20).join() === "255,0,0,255",
    `${pixelAt(shapes, 20, 20)} / ${pixelAt(shapes, 50, 20)}`,
  );

  // each.user reaches user() per copy; anything drawn outside draw.sprites sees 0.
  const userShader = `vec4 effect(vec4 color, vec2 uv) { return vec4(user() / 2.0, 0.0, 0.0, 1.0); }`;
  const userFrame: Frame = { image: img, x: 0, y: 0, w: 8, h: 6 };
  const userScene = await render(
    (draw) => {
      draw.withShader(draw.createShader(userShader), () => {
        draw.sprites([userFrame], new Float32Array([10, 10, 0, 30, 10, 1, 50, 10, 2]), 3, { origin: [0, 0] }, { stride: 3, user: 2 });
        draw.sprite(userFrame, 70, 10, { origin: [0, 0] });
      });
    },
    "webgl2",
    1,
  );
  const reds = [14, 34, 54, 74].map((x) => pixelAt(userScene, x, 13)[0] as number);
  check(
    "each.user gives user() per copy, and 0 outside draw.sprites",
    reds[0] === 0 && Math.abs((reds[1] as number) - 128) <= 1 && reds[2] === 255 && reds[3] === 0,
    reds.join(" / "),
  );

  // draw.sprite's user and user2 reach the shader per sprite in one batch, also as a quad under another transform.
  let spriteUserCalls = 0;
  const spriteUserScene = await render(
    (draw) => {
      draw.withShader(
        draw.createShader(`vec4 effect(vec4 color, highp vec2 uv) { return vec4(user() / 2.0, user2() / 4.0, 0.0, 1.0); }`),
        () => {
          draw.sprite(userFrame, 10, 10, { origin: [0, 0], user: 1, user2: 4 });
          draw.sprite(userFrame, 30, 10, { origin: [0, 0] });
          draw.push();
          draw.translate(0.25, 0);
          draw.sprite(userFrame, 50, 10, { origin: [0, 0], user: 2, user2: 2, smooth: true });
          draw.pop();
          spriteUserCalls = draw.drawCalls;
        },
      );
    },
    "webgl2",
    1,
  );
  const spriteRg = [14, 34, 54].map((x) => pixelAt(spriteUserScene, x, 13).slice(0, 2).join(","));
  const nearRg = (s: string | undefined, r: number, g: number) => {
    const [a, b] = (s ?? "").split(",").map(Number);
    return Math.abs((a as number) - r) <= 1 && Math.abs((b as number) - g) <= 1;
  };
  check(
    "draw.sprite user and user2 reach user() and user2() in one batch, 0 where unset",
    nearRg(spriteRg[0], 128, 255) && nearRg(spriteRg[1], 0, 0) && nearRg(spriteRg[2], 255, 128) && spriteUserCalls === 1,
    `${spriteRg.join(" / ")}, ${spriteUserCalls} draw call(s)`,
  );

  // each.user2 is a second per-copy float beside user, read as user2().
  const user2Shader = `vec4 effect(vec4 color, vec2 uv) { return vec4(user() / 2.0, user2() / 4.0, 0.0, 1.0); }`;
  const user2Scene = await render(
    (draw) => {
      draw.withShader(draw.createShader(user2Shader), () => {
        draw.sprites(
          [userFrame],
          new Float32Array([10, 10, 0, 4, 30, 10, 2, 2, 50, 10, 1, 0]),
          3,
          { origin: [0, 0] },
          { stride: 4, user: 2, user2: 3 },
        );
        draw.sprite(userFrame, 70, 10, { origin: [0, 0] });
      });
    },
    "webgl2",
    1,
  );
  const rg = [14, 34, 54, 74].map((x) => pixelAt(user2Scene, x, 13).slice(0, 2).join(","));
  const near = (s: string | undefined, r: number, g: number) => {
    const [a, b] = (s ?? "").split(",").map(Number);
    return Math.abs((a as number) - r) <= 1 && Math.abs((b as number) - g) <= 1;
  };
  check(
    "each.user2 gives user2() per copy beside user(), and 0 outside draw.sprites",
    near(rg[0], 0, 255) && near(rg[1], 255, 128) && near(rg[2], 128, 0) && near(rg[3], 0, 0),
    rg.join(" / "),
  );

  // Shader.set with arrays and textures (since 0.13).
  const solid = (...colors: string[]) => {
    // One column per colour, 1 px tall.
    const c = document.createElement("canvas");
    c.width = colors.length;
    c.height = 1;
    const g = c.getContext("2d") as CanvasRenderingContext2D;
    colors.forEach((col, i) => {
      g.fillStyle = col;
      g.fillRect(i, 0, 1, 1);
    });
    return c;
  };
  const rgb = (px: Uint8Array, x: number, y: number) => pixelAt(px, x, y).slice(0, 3).join();

  // A vec4 array, indexed across a rect; a float[4] set from 4 numbers (an array, not a vec4); a short array.
  const arrays = await render(
    (draw) => {
      const pool = draw.createShader(`uniform vec4 pool[3];
vec4 effect(vec4 color, vec2 uv) { return pool[int(min(frameUv().x * 3.0, 2.0))]; }`);
      pool.set("pool", new Float32Array([1, 0, 0, 1, 0, 1, 0, 1, 0, 0, 1, 1]));
      draw.withShader(pool, () => draw.rect(0, 0, 60, 20, "#fff"));
      const weights = draw.createShader(`uniform float w[4]; vec4 effect(vec4 color, vec2 uv) { return vec4(w[3], w[0], 0.0, 1.0); }`);
      weights.set("w", [0, 0, 0, 1]);
      draw.withShader(weights, () => draw.rect(0, 30, 20, 20, "#fff"));
      const short = draw.createShader(`uniform vec4 two[2]; vec4 effect(vec4 color, vec2 uv) { return two[0] + two[1]; }`);
      // Only two[0] is set; two[1] keeps its initial zeros.
      short.set("two", new Float32Array([0, 0, 1, 1]));
      draw.withShader(short, () => draw.rect(30, 30, 20, 20, "#fff"));
      // One element by name, as before 0.13: two[1] adds red.
      short.set("two[1]", [1, 0, 0, 0]);
      draw.withShader(short, () => draw.rect(60, 30, 20, 20, "#fff"));
    },
    "webgl2",
    1,
  );
  check(
    "Shader.set takes a vec4 array, a float array from 4 numbers, a short array and one element by name",
    rgb(arrays, 10, 10) === "255,0,0" &&
      rgb(arrays, 30, 10) === "0,255,0" &&
      rgb(arrays, 50, 10) === "0,0,255" &&
      rgb(arrays, 10, 40) === "255,0,0" &&
      rgb(arrays, 40, 40) === "0,0,255" &&
      rgb(arrays, 70, 40) === "255,0,255",
    [rgb(arrays, 10, 10), rgb(arrays, 30, 10), rgb(arrays, 50, 10), rgb(arrays, 10, 40), rgb(arrays, 40, 40), rgb(arrays, 70, 40)].join(
      " / ",
    ),
  );

  let lengthError = "";
  await render(
    (draw) => {
      const s = draw.createShader(`uniform vec4 pool[3]; vec4 effect(vec4 color, vec2 uv) { return pool[1]; }`);
      s.set("pool", new Float32Array(10));
      // Checked when the shader is first used.
      try {
        draw.withShader(s, () => draw.rect(0, 0, 10, 10, "#fff"));
      } catch (e) {
        lengthError = String(e);
      }
    },
    "webgl2",
    1,
  );
  check(
    "Shader.set throws on an array length that doesn't fit, naming the uniform",
    /uniform `pool` is vec4\[3\]/.test(lengthError),
    lengthError,
  );

  // A sampler2D, read with frameUv(); it stays bound across flushes and while 8 other images fill the sprite units.
  const tex = solid("#f00", "#00f");
  const magenta = solid("#f0f");
  const others = Array.from({ length: 8 }, () => art());
  const textured = await render(
    (draw) => {
      const s = draw.createShader(`uniform sampler2D tex; vec4 effect(vec4 color, vec2 uv) { return texture(tex, frameUv()); }`);
      s.set("tex", tex);
      draw.withShader(s, () => {
        draw.rect(0, 0, 40, 20, "#fff");
        // Shapes end the custom batch: the next rect is a new flush.
        roundRect(draw, 100, 100, 4, 4, 1, "#fff");
        draw.rect(0, 30, 40, 20, "#fff");
      });
      const m = draw.createShader(
        `uniform sampler2D m; vec4 effect(vec4 color, vec2 uv) { return texture(m, vec2(0.5)) + source(uv) * 0.0; }`,
      );
      m.set("m", magenta);
      draw.withShader(m, () => {
        for (const [i, o] of others.entries()) draw.sprite(o, 60 + i * 10, 10, { origin: [0, 0] });
      });
    },
    "webgl2",
    1,
  );
  const magentas = others.map((_, i) => rgb(textured, 63 + i * 10, 12));
  check(
    "Shader.set takes a texture, kept bound across flushes and apart from the 8 sprite units",
    rgb(textured, 5, 10) === "255,0,0" &&
      rgb(textured, 35, 10) === "0,0,255" &&
      rgb(textured, 5, 40) === "255,0,0" &&
      rgb(textured, 35, 40) === "0,0,255" &&
      magentas.every((p) => p === "255,0,255"),
    [rgb(textured, 5, 10), rgb(textured, 35, 10), rgb(textured, 5, 40), rgb(textured, 35, 40), ...magentas].join(" / "),
  );

  // asData(img, { premultiply: false }) keeps colour where alpha is below 255; a plain upload multiplies it by alpha.
  const halfRed = document.createElement("canvas");
  halfRed.width = halfRed.height = 1;
  const halfCtx = halfRed.getContext("2d") as CanvasRenderingContext2D;
  halfCtx.putImageData(new ImageData(new Uint8ClampedArray([200, 0, 0, 128]), 1, 1), 0, 0);
  const png = halfRed.toDataURL("image/png");
  const loadPng = async () => {
    const el = new Image();
    el.src = png;
    await el.decode();
    return el;
  };
  const straightImg = asData(await loadPng(), { premultiply: false });
  const premultipliedImg = await loadPng();
  const readRed = await render(
    (draw) => {
      const read = draw.createShader(
        "uniform sampler2D t; vec4 effect(vec4 color, highp vec2 uv) { return vec4(texture(t, vec2(0.5)).ra, 0.0, 1.0); }",
      );
      draw.withShader(read, () => {
        read.set("t", straightImg);
        draw.rect(0, 0, 10, 10, "#fff");
        read.set("t", premultipliedImg);
        draw.rect(20, 0, 10, 10, "#fff");
      });
    },
    "webgl2",
    1,
  );
  const [straightRed, straightAlpha] = pixelAt(readRed, 5, 5);
  const [premultipliedRed] = pixelAt(readRed, 25, 5);
  check(
    "asData(img, { premultiply: false }) uploads straight alpha, a plain image premultiplied",
    Math.abs((straightRed as number) - 200) <= 2 &&
      Math.abs((straightAlpha as number) - 128) <= 1 &&
      Math.abs((premultipliedRed as number) - 100) <= 2,
    `straight ${straightRed},a ${straightAlpha} / premultiplied ${premultipliedRed}`,
  );

  // A render target as a texture: its uv.y runs bottom to top. The per-copy program (draw.sprites) gets it too.
  const fromTarget = await render(
    (draw) => {
      const t = draw.createTarget(10, 10);
      draw.into(t, () => {
        draw.rect(0, 0, 10, 5, "#f00");
        draw.rect(0, 5, 10, 5, "#00f");
      });
      const s = draw.createShader(`uniform sampler2D t; vec4 effect(vec4 color, vec2 uv) { return texture(t, frameUv()); }`);
      s.set("t", t);
      draw.withShader(s, () => {
        draw.rect(0, 0, 20, 20, "#fff");
        draw.sprites([{ image: img, x: 0, y: 0, w: 8, h: 6 }], new Float32Array([40, 0, 60, 0]), 2, {
          origin: [0, 0],
          scaleX: 3,
          scaleY: 3,
        });
      });
    },
    "webgl2",
    1,
  );
  check(
    "Shader.set takes a render target (uv.y from its bottom row), in rects and draw.sprites copies",
    rgb(fromTarget, 10, 2) === "0,0,255" &&
      rgb(fromTarget, 10, 17) === "255,0,0" &&
      rgb(fromTarget, 50, 2) === "0,0,255" &&
      rgb(fromTarget, 70, 15) === "255,0,0",
    [rgb(fromTarget, 10, 2), rgb(fromTarget, 10, 17), rgb(fromTarget, 50, 2), rgb(fromTarget, 70, 15)].join(" / "),
  );

  // Uniforms the compiler removed: arrays and textures on them do nothing.
  let unusedError = "";
  const unused = await render(
    (draw) => {
      const s = draw.createShader(`uniform vec4 gone[4]; uniform sampler2D alsoGone;
vec4 effect(vec4 color, vec2 uv) { return vec4(0.0, 1.0, 0.0, 1.0); }`);
      s.set("gone", new Float32Array(7)).set("alsoGone", tex).set("neverDeclared", [1, 2, 3]);
      try {
        draw.withShader(s, () => draw.rect(0, 0, 20, 20, "#fff"));
      } catch (e) {
        unusedError = String(e);
      }
    },
    "webgl2",
    1,
  );
  check(
    "Shader.set on uniforms the compiler removed does nothing",
    unusedError === "" && rgb(unused, 10, 10) === "0,255,0",
    `${JSON.stringify(unusedError)} / ${rgb(unused, 10, 10)}`,
  );

  // Canvas 2D: a shader with arrays and textures still draws without the effect.
  const plain2d = await render((draw) => draw.sprite(img, 10, 10), "2d");
  const shaded2d = await render((draw) => {
    const s = draw.createShader(`uniform vec4 pool[2]; uniform sampler2D tex; vec4 effect(vec4 color, vec2 uv) { return pool[0]; }`);
    s.set("pool", new Float32Array(3)).set("tex", tex);
    draw.withShader(s, () => draw.sprite(img, 10, 10));
  }, "2d");
  record("Canvas 2D draws a shader with arrays and textures without the effect", plain2d, shaded2d);
}

// ---- Adversarial QA (expected to FAIL on the current source) ----
{
  // sprites() with count > positions.length / 2: the copies that exist should still draw.
  for (const backend of ["webgl2", "2d"] as const) {
    const two = new Float32Array([20, 20, 50, 20]);
    const px = await render((draw) => draw.sprites(img, two, 5), backend, 1);
    check(
      `ADV sprites() with count beyond positions still draws the real copies (${backend})`,
      pixelAt(px, 20, 20).join() !== "16,32,48,255" && pixelAt(px, 50, 20).join() !== "16,32,48,255",
      `${pixelAt(px, 20, 20)} / ${pixelAt(px, 50, 20)}`,
    );
  }

  // A render target larger than MAX_TEXTURE_SIZE must fail loudly, not draw nothing silently.
  let error = "";
  await render(
    (draw) => {
      const gl = (draw.raw as { gl: WebGL2RenderingContext }).gl;
      const max = gl.getParameter(gl.MAX_TEXTURE_SIZE) as number;
      try {
        const t = draw.createTarget(max * 2, 4);
        draw.into(t, () => draw.rect(0, 0, 4, 4, "#f00"));
        draw.sprite(t, 0, 0, { origin: [0, 0] });
      } catch (e) {
        error = String(e);
      }
    },
    "webgl2",
    1,
  );
  check("ADV oversized render target throws", error !== "", JSON.stringify(error.slice(0, 80)));

  // Same scene on both backends: smooth sprite after a clip that drew smooth sprites.
  const big = document.createElement("canvas");
  big.width = 4;
  big.height = 4;
  const g = big.getContext("2d") as CanvasRenderingContext2D;
  g.fillStyle = "#fff";
  g.fillRect(0, 0, 2, 4);
  g.fillStyle = "#000";
  g.fillRect(2, 0, 2, 4);
  const clipScene = (draw: Draw) => {
    draw.sprite(big, 10, 10); // nearest
    draw.clip(0, 0, 40, 40, () => draw.sprite(big, 20, 20, { smooth: true, scaleX: 8, scaleY: 8 }));
    draw.sprite(big, 100, 60, { smooth: true, scaleX: 8, scaleY: 8 });
  };
  const gl2 = await render(clipScene, "webgl2", 1);
  const c2d = await render(clipScene, "2d", 1);
  // Compare only the last sprite's area, where filtering decides the gradient.
  let differ = 0;
  for (let y = 46; y < 74; y++)
    for (let x = 86; x < 114; x++) {
      const a = pixelAt(gl2, x, y);
      const b = pixelAt(c2d, x, y);
      if (Math.abs((a[0] as number) - (b[0] as number)) > 24) differ++;
    }
  check("ADV Canvas 2D smoothing survives a clip (matches WebGL2)", differ < 20, `${differ} px differ by > 24`);
}

// Canvas 2D tint and flash on partly transparent pixels match WebGL2, on the canvas and in a transparent
// render target (whose alpha then shows when it's drawn).
{
  const half = document.createElement("canvas");
  half.width = 8;
  half.height = 8;
  const g = half.getContext("2d") as CanvasRenderingContext2D;
  g.fillStyle = "#cffb2d";
  g.fillRect(0, 0, 8, 8);
  g.clearRect(0, 2, 8, 2);
  g.fillStyle = "rgba(255,255,0,0.5)";
  g.fillRect(0, 2, 8, 2);
  g.fillStyle = "rgba(200,40,90,0.25)";
  g.fillRect(0, 6, 8, 2);
  const paint = (draw: Draw) => {
    draw.sprite(half, 4, 4, { origin: [0, 0], scaleX: 4, scaleY: 4, tint: "#40c0ff", alpha: 0.6 });
    draw.sprite(half, 40, 4, { origin: [0, 0], scaleX: 4, scaleY: 4, flash: 0.7 });
    draw.sprite(half, 76, 4, { origin: [0, 0], scaleX: 4, scaleY: 4, tint: "#ff8040", flash: 0.4, alpha: 0.8 });
  };
  const scene = (draw: Draw) => {
    paint(draw);
    const t = draw.createTarget(W, 40);
    draw.into(t, () => paint(draw), 0);
    draw.sprite(t, 0, 50, { origin: [0, 0] });
    draw.disposeTarget(t);
  };
  const gl2 = await render(scene, "webgl2", 1);
  const c2d = await render(scene, "2d", 1);
  let worst = 0;
  for (let i = 0; i < gl2.length; i++) worst = Math.max(worst, Math.abs((gl2[i] as number) - (c2d[i] as number)));
  check("Canvas 2D tint/flash on partial alpha matches WebGL2", worst <= 2, `max channel error ${worst}`);
}

// Real context loss (WEBGL_lose_context): drawing while lost is skipped without errors, and after restore
// the same scene draws the same pixels as a fresh renderer. Render targets come back blank (documented).
{
  const read = (gl: WebGL2RenderingContext) => {
    const out = new Uint8Array(W * H * 4);
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, out);
    return out;
  };
  // A static layer recorded before the loss: its GPU buffers die with the context and must be rebuilt.
  const layers = new WeakMap<Draw, ReturnType<Draw["record"]>>();
  const scene = (draw: Draw) => {
    busy(draw);
    draw.sprites(img, pos, 20, { tint: "#8f8" }, { scale: new Float32Array(20).fill(1.5) });
    let layer = layers.get(draw);
    if (!layer) {
      layer = draw.record((d) => {
        for (let i = 0; i < 12; i++) d.sprite(img, (i % 6) * 10, Math.floor(i / 6) * 8, { origin: [0, 0], tint: i % 2 ? "#f88" : "#fff" });
      });
      layers.set(draw, layer);
    }
    draw.push();
    draw.translate(80.5, 60);
    draw.replay(layer);
    draw.pop();
  };
  const fresh = await render(scene, "webgl2", 1);
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const draw = createRenderer(canvas, { backend: "webgl2", smooth: false });
  const raw = draw.raw;
  if (raw.kind !== "webgl2") throw new Error("needs WebGL2");
  const gl = raw.gl;
  const ext = gl.getExtension("WEBGL_lose_context");
  const frame = () => {
    draw.resize(W, H);
    draw.begin("#102030", W, H, 1);
    scene(draw);
    draw.end();
  };
  frame();
  const event = (name: string) =>
    new Promise<string>((r) => {
      canvas.addEventListener(name, () => r("fired"), { once: true });
      setTimeout(() => r("timed out"), 3000);
    });
  const lost = event("webglcontextlost");
  ext?.loseContext();
  const lostState = await lost;
  let threwWhileLost = false;
  try {
    frame();
  } catch {
    threwWhileLost = true;
  }
  // A restore requested straight after the loss never fired webglcontextrestored here; real losses last a while.
  await new Promise((r) => setTimeout(r, 250));
  const restored = event("webglcontextrestored");
  ext?.restoreContext();
  const restoredState = await restored;
  await new Promise((r) => setTimeout(r, 0));
  frame();
  const after = read(gl);
  // readPixels is bottom row first; flip to compare with render()'s top-down output.
  const flipped = new Uint8Array(after.length);
  for (let y = 0; y < H; y++) flipped.set(after.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
  check(
    "context loss: no throw while lost",
    !!ext && !threwWhileLost && draw.contextLost === false,
    ext ? `lost ${lostState}, restored ${restoredState}, contextLost after: ${draw.contextLost}` : "WEBGL_lose_context unavailable",
  );
  record("context loss: same pixels after restore as a fresh renderer", fresh, flipped);
  draw.dispose();
}

// transparent: true. A see-through clear replaces last frame (not blends over it), and drawn pixels are opaque.
for (const backend of ["webgl2", "2d"] as const) {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const draw = createRenderer(canvas, { backend, smooth: false, transparent: true });
  await draw.ready;
  draw.resize(W, H);
  draw.begin("#f00", W, H, 1); // an opaque first frame, to prove the next clear removes it
  draw.end();
  draw.begin("#0000", W, H, 1);
  draw.rect(10, 10, 20, 20, "#0f0");
  draw.end();
  const raw = draw.raw;
  const px = (x: number, y: number) => {
    const out = new Uint8Array(4);
    if (raw.kind === "webgl2") raw.gl.readPixels(x, H - 1 - y, 1, 1, raw.gl.RGBA, raw.gl.UNSIGNED_BYTE, out);
    else out.set(raw.ctx.getImageData(x, y, 1, 1).data);
    return [...out];
  };
  const outside = px(2, 2);
  const inside = px(20, 20);
  check(
    `transparent canvas: see-through clear, opaque draws (${backend})`,
    outside[3] === 0 && inside[1] === 255 && inside[3] === 255,
    `outside ${outside} / inside ${inside}`,
  );
  draw.dispose();
  if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
}

// Text atlas (WebGL2): strings added after a page is on the GPU upload only their own rectangle. Draw them
// straight away (the first string uploads the page, the rest go through region uploads), and compare with a
// renderer that rasterised them all first (one whole-page upload). Same pixels means the region path is right.
{
  const labels = Array.from({ length: 60 }, (_, i) => `${(i * 7919) % 1000}`);
  const scene = (warm: boolean) => (draw: Draw) => {
    if (warm) for (const t of labels) draw.measure(t, "bold 9px monospace");
    labels.forEach((t, i) => {
      draw.text(t, 2 + (i % 6) * 13, 2 + Math.floor(i / 6) * 5.5, { font: "bold 9px monospace", color: i % 2 ? "#cffb2d" : "#fff" });
    });
  };
  record("text atlas: region uploads == whole-page upload (webgl2)", await render(scene(true)), await render(scene(false)));
}

// Blend modes: WebGL2 matches Canvas 2D on the opaque canvas, for opaque and partly transparent drawing.
{
  const scene = (draw: Draw) => {
    draw.rect(0, 0, 160, 60, "#80a0c0");
    draw.rect(0, 60, 160, 60, "#e04020");
    (["normal", "add", "multiply", "screen", "erase"] as const).forEach((mode, i) => {
      draw.blend(mode);
      draw.rect(4 + i * 30, 10, 24, 100, "#c8f040");
      draw.rect(4 + i * 30, 40, 24, 40, "#2060ff80");
    });
    draw.blend("normal");
  };
  const gl2 = await render(scene, "webgl2", 1);
  const c2d = await render(scene, "2d", 1);
  const modes = ["normal", "add", "multiply", "screen", "erase"];
  const worst = modes.map(() => 0);
  for (let i = 0; i < gl2.length; i++) {
    // Erase leaves the canvas see-through; compare colour only where something is left.
    if (i % 4 !== 3 && ((gl2[i - (i % 4) + 3] as number) === 0 || (c2d[i - (i % 4) + 3] as number) === 0)) continue;
    const column = Math.min(modes.length - 1, Math.floor((((i / 4) % W) - 2) / 30));
    if (column >= 0) worst[column] = Math.max(worst[column] as number, Math.abs((gl2[i] as number) - (c2d[i] as number)));
  }
  // Erasing an opaque canvas shows whatever the browser composites under it (black in Chrome, not in WebKit), so
  // erase is checked where it's meant to be used: in a render target, which is then drawn over a background.
  worst[4] = 0;
  const holes = (draw: Draw) => {
    const t = draw.createTarget(80, 60);
    draw.into(t, () => {
      draw.rect(0, 0, 80, 60, "#c8f040");
      draw.blend("erase");
      draw.circle(40, 30, 18, "#fff");
      draw.rect(4, 4, 30, 10, "#fff8");
      draw.blend("normal"); // into() keeps the blend mode, by design
    });
    draw.rect(0, 0, 160, 120, "#2060ff");
    draw.sprite(t, 0, 0, { origin: [0, 0], scaleX: 2, scaleY: 2 });
    draw.disposeTarget(t);
  };
  const [eg, ec] = [await render(holes, "webgl2", 1), await render(holes, "2d", 1)];
  for (let i = 0; i < eg.length; i++) worst[4] = Math.max(worst[4] as number, Math.abs((eg[i] as number) - (ec[i] as number)));
  check(
    "blend modes: WebGL2 matches Canvas 2D (erase in a render target)",
    Math.max(...worst) <= 2,
    `max channel error ${modes.map((m, k) => `${m} ${worst[k]}`).join(", ")}`,
  );
}

// Shapes: WebGL2's tessellation matches Canvas 2D's rasteriser away from edges, and edges stay close.
{
  const scene = (draw: Draw) => {
    polygon(draw, [10, 10, 70, 14, 40, 30, 66, 54, 12, 50], "#cffb2d");
    roundRect(draw, 84, 8, 64, 40, 12, "#e23");
    roundRect(draw, 84, 60, 64, 40, 10, "#fff", 4);
    ring(draw, 40, 84, 22, 5, "#40c0ff");
    polyline(draw, [8, 112, 40, 100, 72, 112], 3, "#ffd36b");
    draw.push();
    draw.translate(120, 80);
    draw.rotate(0.4);
    polygon(draw, [-10, -10, 10, -10, 10, 10, -10, 10], "#f0f8");
    draw.pop();
  };
  for (const scale of [1, 2]) {
    const gl2 = await render(scene, "webgl2", scale);
    const c2d = await render(scene, "2d", scale);
    let interior = 0;
    let edge = 0;
    for (let i = 0; i < gl2.length; i += 4) {
      const d = Math.max(...[0, 1, 2].map((k) => Math.abs((gl2[i + k] as number) - (c2d[i + k] as number))));
      // Interior: the 3×3 neighbourhood is one colour in the Canvas 2D frame.
      const x = (i / 4) % W;
      const y = Math.floor(i / 4 / W);
      let flat = x > 0 && y > 0 && x < W - 1 && y < H - 1;
      for (let dy = -1; flat && dy <= 1; dy++)
        for (let dx = -1; flat && dx <= 1; dx++) {
          const j = i + (dy * W + dx) * 4;
          if (c2d[j] !== c2d[i] || c2d[j + 1] !== c2d[i + 1] || c2d[j + 2] !== c2d[i + 2]) flat = false;
        }
      if (flat) interior = Math.max(interior, d);
      else edge += d > 48 ? 1 : 0;
    }
    check(
      `shapes: WebGL2 matches Canvas 2D (scale ${scale})`,
      interior <= 2 && edge < 40 * scale,
      `interior max error ${interior}, ${edge} edge px off by > 48, ${gl2.filter((v, k) => k % 4 === 1 && v !== 0x20).length} px drawn`,
    );
  }
}

// tiled() == the same tiles drawn by hand under a clip; nineSlice() on WebGL2 == Canvas 2D.
{
  const tile = { image: img, x: 1, y: 1, w: 6, h: 4 };
  const byHand = (draw: Draw) =>
    draw.clip(5, 7, 61, 45, () => {
      for (let y = 7 - 3; y < 52; y += 4) for (let x = 5 - 2; x < 66; x += 6) draw.sprite(tile, x, y, { origin: [0, 0] });
    });
  const tiledScene = (draw: Draw) => tiled(draw, tile, 5, 7, 61, 45, { offsetX: 2, offsetY: 3 });
  record("tiled() == clipped sprite() grid (webgl2)", await render(tiledScene), await render(byHand));
  const panel = (draw: Draw) => {
    nineSlice(draw, img, 4, 4, 60, 30, 2);
    nineSlice(draw, img, 4, 40, 70, 16, [1, 1, 3, 2], { tint: "#8cf" });
  };
  record("nineSlice(): WebGL2 == Canvas 2D", await render(panel, "webgl2"), await render(panel, "2d"));
}

// mask(): a rectangle mask == clip(); a soft mask matches across backends; masks nest and work inside into().
{
  const content = (draw: Draw) => {
    draw.rect(0, 0, 80, 60, "#334");
    for (let i = 0; i < 20; i++) draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number, { scaleX: 2, scaleY: 2 });
    draw.text("mask", 20, 20, { color: "#fff" });
  };
  const clipped = (draw: Draw) => draw.clip(10, 8, 50, 30, () => content(draw));
  const masked = (draw: Draw) =>
    mask(
      draw,
      () => draw.rect(10, 8, 50, 30, "#fff"),
      () => content(draw),
    );
  for (const backend of ["webgl2", "2d"] as const)
    record(`mask(rect) == clip(rect) (${backend})`, await render(masked, backend), await render(clipped, backend));
  const soft = (draw: Draw) => {
    draw.rect(0, 0, 80, 60, "#a33");
    mask(
      draw,
      () => {
        draw.circle(40, 30, 22, "#fff8");
        polygon(draw, [4, 4, 30, 4, 4, 30], "#fff");
      },
      () =>
        mask(
          draw,
          () => draw.rect(0, 0, 60, 60, "#fff"),
          () => content(draw),
        ),
    );
    const t = draw.createTarget(40, 30);
    draw.into(t, () =>
      mask(
        draw,
        () => draw.circle(20, 15, 12, "#fff"),
        () => draw.rect(0, 0, 40, 30, "#cffb2d"),
      ),
    );
    draw.sprite(t, 40, 30, { origin: [0, 0] });
    draw.disposeTarget(t);
  };
  const gl2 = await render(soft, "webgl2");
  const c2d = await render(soft, "2d");
  let off = 0;
  for (let i = 0; i < gl2.length; i += 4) {
    const d = Math.max(...[0, 1, 2].map((k) => Math.abs((gl2[i + k] as number) - (c2d[i + k] as number))));
    if (d > 48) off++;
  }
  check("soft, nested and in-target masks: WebGL2 matches Canvas 2D", off < 80, `${off} px off by > 48`);
}

// Offscreen passes inside a clip, and nested at render scale 2 (render() draws at 2x): each must equal drawing
// the same content directly. A full-cover mask shape or a zero-strength filter keeps everything, so any
// difference is a leaked clip, a stale pooled target or content drawn in the wrong units.
{
  const content = (draw: Draw) => {
    draw.rect(0, 0, 80, 60, "#334");
    for (let i = 0; i < 20; i++) draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number, { scaleX: 2, scaleY: 2 });
  };
  const keep = (draw: Draw) => draw.rect(0, 0, 80, 60, "#fff");
  const after = (draw: Draw) => draw.rect(62, 42, 16, 16, "#f0f"); // outside the clip: must still land
  const direct = (draw: Draw) => {
    draw.clip(10, 8, 50, 30, () => content(draw));
    after(draw);
  };
  const maskInClip = (draw: Draw) => {
    draw.clip(10, 8, 50, 30, () =>
      mask(
        draw,
        () => keep(draw),
        () => content(draw),
      ),
    );
    after(draw);
  };
  const blurred = (draw: Draw) => {
    draw.clip(10, 8, 50, 30, () => filter(draw, [blur(3)], () => content(draw)));
    after(draw);
  };
  const polluted = (draw: Draw) => {
    // A full-screen blur first, so the pooled target holds bright pixels outside the clip for the blur to sample.
    filter(draw, [blur(3)], () => draw.rect(0, 0, 80, 60, "#fff"));
    draw.rect(0, 0, 80, 60, "#102030");
    blurred(draw);
  };
  const nested = (draw: Draw) => {
    const t = draw.createTarget(8, 8);
    mask(
      draw,
      () => keep(draw),
      () => {
        draw.into(t, () => draw.rect(0, 0, 8, 8, "#fff"));
        content(draw);
        mask(
          draw,
          () => keep(draw),
          () => after(draw),
        );
      },
    );
    draw.disposeTarget(t);
  };
  const plain = (draw: Draw) => {
    content(draw);
    after(draw);
  };
  for (const backend of ["webgl2", "2d"] as const) {
    record(`mask inside clip == clip (${backend})`, await render(maskInClip, backend), await render(direct, backend));
    record(
      `filter inside clip after an unclipped filter == alone (${backend})`,
      await render(polluted, backend),
      await render(blurred, backend),
    );
    record(`into() and mask nested in a mask at 2x == direct (${backend})`, await render(nested, backend), await render(plain, backend));
  }
}

// filter(): WebGL2's passes match the browser's CSS filters on Canvas 2D.
{
  const content = (draw: Draw) => {
    draw.rect(10, 10, 30, 20, "#e23");
    draw.rect(40, 10, 30, 20, "#2a6cff");
    draw.circle(40, 40, 14, "#cffb2d");
    for (let i = 0; i < 20; i++) draw.sprite(img, pos[i * 2] as number, pos[i * 2 + 1] as number);
  };
  const cases: [string, Filter[], number][] = [
    ["grayscale", [grayscale()], 3],
    ["sepia", [sepia(0.7)], 3],
    ["saturate", [saturate(1.8)], 3],
    ["hueRotate", [hueRotate(2)], 3],
    ["brightness, contrast", [brightness(1.3), contrast(0.6)], 3],
    ["invert", [invert()], 3],
    ["blur", [blur(2)], 8],
    ["blur then grayscale", [blur(1.5), grayscale(0.5)], 8],
    ["large blur (30 device px)", [blur(15)], 8],
  ];
  // Firefox's own ctx.filter differs from the Filter Effects matrices by up to 16/255 on some pixels (measured
  // 2026-10-21, Firefox 157); WebGL2 follows the spec, so the fallback gets that browser's tolerance.
  const firefox = navigator.userAgent.includes("Firefox");
  for (const [name, filters, base] of cases) {
    const tolerance = firefox ? Math.max(base, 16) : base;
    if (!canvasFilters()) {
      check(`filter ${name}: Canvas 2D has no ctx.filter here, so it draws unfiltered (warned)`, true, "not supported");
      continue;
    }
    const scene = (draw: Draw) => {
      draw.rect(0, 0, 80, 60, "#203040");
      filter(draw, filters, () => content(draw));
    };
    const unfiltered = (draw: Draw) => {
      draw.rect(0, 0, 80, 60, "#203040");
      content(draw);
    };
    const gl2 = await render(scene, "webgl2");
    const c2d = await render(scene, "2d");
    const plain = await render(unfiltered);
    const plain2d = await render(unfiltered, "2d");
    // Judge the filter, not the rasteriser: skip pixels where the unfiltered frames already differ. Chrome's
    // software Canvas 2D (CI, no GPU) draws circle and sprite edges a few levels off, and a colour matrix spreads
    // that over every channel.
    let worst = 0;
    let off = 0;
    for (let p = 0; p < gl2.length; p += 4) {
      let rasterised = false;
      for (let c = 0; c < 3; c++) if (Math.abs((plain[p + c] as number) - (plain2d[p + c] as number)) > 3) rasterised = true;
      if (rasterised) continue;
      for (let c = 0; c < 3; c++) {
        const d = Math.abs((gl2[p + c] as number) - (c2d[p + c] as number));
        worst = Math.max(worst, d);
        if (d > tolerance) off++;
      }
    }
    check(`filter ${name}: WebGL2 matches Canvas 2D`, off < 60, `max error ${worst}, ${off} channels over ${tolerance}`);
    // And it did something: a matching pair of unfiltered frames would pass the check above too.
    check(`filter ${name}: changes the image`, diff(gl2, plain) > 500, `${diff(gl2, plain)} px changed`);
  }
}

// Sprites that join a pending shape batch draw exactly what they draw in their own batches (an identity custom
// shader keeps them out of the shape batch), with tint, flash, alpha, smoothing, several textures and order.
{
  const other = art();
  const scene = (split: boolean) => (draw: Draw) => {
    const body = () => {
      for (let i = 0; i < 12; i++) {
        const x = 4 + (i % 4) * 19;
        const y = 4 + Math.floor(i / 4) * 18;
        roundRect(draw, x, y, 16, 14, 4, i % 2 ? "#2a6cff" : "#e23");
        draw.sprite(i % 3 ? img : other, x + 8, y + 7, {
          tint: i % 2 ? "#fff" : "#8cf",
          flash: i === 5 ? 0.4 : 0,
          alpha: i === 7 ? 0.5 : 1,
          smooth: i % 4 === 0,
          rotation: i * 0.3,
        });
        ring(draw, x + 8, y + 7, 5, 1, "#ffd36b");
      }
    };
    if (split) draw.withShader(identity, body);
    else body();
  };
  const identity = new Shader("vec4 effect(vec4 color, vec2 uv) { return source(uv) * color; }");
  const [joined, split] = [await render(scene(false)), await render(scene(true))];
  let worst = 0;
  for (let i = 0; i < joined.length; i++) worst = Math.max(worst, Math.abs((joined[i] as number) - (split[i] as number)));
  check("sprites joining a shape batch == their own batches (webgl2)", worst <= 1, `max channel error ${worst}`);
}

// A mesh of two triangles covering a frame draws what draw.sprite draws, and a bent mesh looks the same on both
// backends (Canvas 2D clips each triangle, so its shared edges get a tolerance).
{
  const quadMesh = (draw: Draw, f: Frame, x: number, y: number, tint?: string, alpha?: number) =>
    mesh(draw, f, [x, y, x + f.w, y, x, y + f.h, x + f.w, y + f.h], [0, 0, f.w, 0, 0, f.h, f.w, f.h], [0, 1, 2, 1, 3, 2], {
      tint,
      alpha,
    });
  const frame: Frame = { image: img, x: 1, y: 1, w: 6, h: 4 };
  const scene = (asMesh: boolean) => (draw: Draw) => {
    for (let i = 0; i < 6; i++) {
      const x = 4 + i * 12;
      const f = i % 2 ? frame : { image: img, x: 0, y: 0, w: 8, h: 6 };
      const tint = i % 3 === 1 ? "#8cf" : undefined;
      const alpha = i === 4 ? 0.5 : undefined;
      if (asMesh) quadMesh(draw, f, x, 10, tint, alpha);
      else draw.sprite(f, x, 10, { origin: [0, 0], tint, alpha });
    }
  };
  for (const backend of ["webgl2", "2d"] as const) {
    const [asMesh, asSprite] = [await render(scene(true), backend), await render(scene(false), backend)];
    let worst = 0;
    let off = 0;
    for (let i = 0; i < asMesh.length; i++) {
      const e = Math.abs((asMesh[i] as number) - (asSprite[i] as number));
      worst = Math.max(worst, e);
      if (e > 2) off++;
    }
    if (backend === "webgl2") check("mesh quad == sprite (webgl2)", worst <= 1, `max channel error ${worst}`);
    // Canvas 2D overlaps triangles by half a device pixel to hide seams, which blends the shared diagonal twice.
    else check("mesh quad ~ sprite (2d): faint diagonal only", worst <= 32 && off < 240, `${off} channels off by > 2, max ${worst}`);
  }

  const wave = (draw: Draw) => {
    const cols = 8;
    const xy: number[] = [];
    const uv: number[] = [];
    const ix: number[] = [];
    for (let j = 0; j <= 1; j++)
      for (let i = 0; i <= cols; i++) {
        xy.push(6 + i * 8, 12 + j * 30 + Math.sin(i * 0.8) * 6);
        uv.push((i / cols) * 8, j * 6);
      }
    for (let i = 0; i < cols; i++) ix.push(i, i + 1, i + cols + 1, i + 1, i + cols + 2, i + cols + 1);
    mesh(draw, img, xy, uv, ix);
  };
  const [gl2, c2d] = [await render(wave, "webgl2"), await render(wave, "2d")];
  let off = 0;
  for (let i = 0; i < gl2.length; i++) if (Math.abs((gl2[i] as number) - (c2d[i] as number)) > 48) off++;
  check("bent mesh: WebGL2 matches Canvas 2D", off < 300, `${off} channels off by > 48`);
  check("bent mesh: draws something", diff(gl2, await render(() => {}, "webgl2")) > 1000, "");
}

// Top-down pixels of a WebGL2 canvas (readPixels is bottom row first).
function readTopDown(gl: WebGL2RenderingContext): Uint8Array {
  const out = new Uint8Array(W * H * 4);
  gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, out);
  const flipped = new Uint8Array(out.length);
  for (let y = 0; y < H; y++) flipped.set(out.subarray((H - 1 - y) * W * 4, (H - y) * W * 4), y * W * 4);
  return flipped;
}

// begin(null) draws over the previous frame instead of clearing it.
{
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const draw = createRenderer(canvas, { backend: "webgl2", smooth: false });
  draw.resize(W, H);
  draw.begin("#102030", W, H, 1);
  busy(draw);
  draw.end();
  draw.begin(null, W, H, 1);
  draw.end();
  draw.begin(null, W, H, 1);
  draw.rect(100, 90, 20, 20, "#f0f");
  draw.end();
  const gl = (draw.raw as { gl: WebGL2RenderingContext }).gl;
  const kept = readTopDown(gl);
  draw.dispose();
  gl.getExtension("WEBGL_lose_context")?.loseContext();
  record(
    "begin(null) keeps the previous frame",
    kept,
    await render(
      (d) => {
        busy(d);
        d.rect(100, 90, 20, 20, "#f0f");
      },
      "webgl2",
      1,
    ),
  );
}

// transform() applied step by step is the same as translate, rotate and scale.
{
  const scene = (viaTransform: boolean) => (draw: Draw) => {
    if (viaTransform) {
      draw.transform(1, 0, 0, 1, 20, 10);
      draw.transform(Math.cos(0.5), Math.sin(0.5), -Math.sin(0.5), Math.cos(0.5), 0, 0);
      draw.transform(1.5, 0, 0, 0.75, 0, 0);
    } else {
      draw.translate(20, 10);
      draw.rotate(0.5);
      draw.scale(1.5, 0.75);
    }
    busy(draw);
  };
  record("transform() == translate, rotate, scale", await render(scene(false)), await render(scene(true)));
}

/**
 * A small WebGL1-minded host engine on a WebGL2 context: its own program and VAO, a nearest-filtered texture set
 * through texParameteri (no sampler objects), scissored draws, and no assumptions reset between draws beyond
 * rebinding its program, VAO and texture, like Phaser.
 */
function host(gl: WebGL2RenderingContext) {
  const compile = (type: number, src: string) => {
    const s = gl.createShader(type) as WebGLShader;
    gl.shaderSource(s, src);
    gl.compileShader(s);
    return s;
  };
  const program = gl.createProgram() as WebGLProgram;
  gl.attachShader(
    program,
    compile(gl.VERTEX_SHADER, "attribute vec2 a; varying vec2 v; void main() { v = a; gl_Position = vec4(a * 2.0 - 1.0, 0.0, 1.0); }"),
  );
  gl.attachShader(
    program,
    compile(
      gl.FRAGMENT_SHADER,
      "precision mediump float; uniform sampler2D t; varying vec2 v; void main() { gl_FragColor = texture2D(t, v); }",
    ),
  );
  gl.bindAttribLocation(program, 0, "a");
  gl.linkProgram(program);
  const vao = gl.createVertexArray();
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, gl.createBuffer());
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([0, 0, 1, 0, 0, 1, 1, 1]), gl.STATIC_DRAW);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  const checker = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, checker);
  const px = new Uint8Array(4 * 4 * 4);
  for (let i = 0; i < 16; i++) px.set((i + Math.floor(i / 4)) % 2 ? [255, 255, 255, 255] : [200, 30, 30, 255], i * 4);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 4, 4, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  const draw = (tex: WebGLTexture | null, x: number, y: number, w: number, h: number) => {
    gl.useProgram(program);
    gl.bindVertexArray(vao);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.viewport(x, H - y - h, w, h);
    gl.enable(gl.SCISSOR_TEST);
    gl.scissor(x, H - y - h, w, h);
    gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
  };
  return {
    clear() {
      gl.disable(gl.SCISSOR_TEST);
      gl.clearColor(0x10 / 255, 0x20 / 255, 0x30 / 255, 1);
      gl.clear(gl.COLOR_BUFFER_BIT);
    },
    /** The checker magnified into a pixel rectangle (top-left origin): a linear sampler left bound would blur it. */
    checker: (x: number, y: number, w: number, h: number) => draw(checker, x, y, w, h),
    /** A framebuffer with a W×H nearest texture, and a 1:1 draw of that texture to the canvas. */
    framebuffer() {
      const tex = gl.createTexture();
      gl.bindTexture(gl.TEXTURE_2D, tex);
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, W, H, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
      gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
      const fbo = gl.createFramebuffer();
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      return { fbo, blit: () => draw(tex, 0, 0, W, H) };
    },
    scissor(x: number, y: number, w: number, h: number) {
      gl.enable(gl.SCISSOR_TEST);
      gl.scissor(x, H - y - h, w, h);
    },
  };
}

function hostCanvas(): WebGL2RenderingContext {
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  canvas.addEventListener("webglcontextlost", (e) => e.preventDefault());
  return canvas.getContext("webgl2", { alpha: false, antialias: false, premultipliedAlpha: true }) as WebGL2RenderingContext;
}

// spryte on a host's context, between the host's own draws. Inside the host's scissor (x < 100), spryte's pixels
// match the owned renderer with the same clip; the host's draw after spryte matches the host alone (no program,
// VAO, texture-filter or scissor leak); nothing is drawn outside the host's scissor.
{
  const scene = (draw: Draw) => {
    busy(draw);
    draw.clip(80, 10, 70, 50, () => draw.rect(0, 0, W, H, "#ff0"));
    // Offscreen passes: their targets are the host framebuffer's size and composite back under its scissor.
    mask(
      draw,
      () => draw.circle(60, 70, 25, "#fff"),
      () => draw.rect(30, 40, 60, 60, "#0ff"),
    );
    draw.sprite(img, 30, 90, { smooth: true, scaleX: 3, scaleY: 3 }); // last batch: the linear sampler on unit 0
  };
  const owned = await render((d) => d.clip(0, 0, 100, H, () => scene(d)), "webgl2", 1);
  const expected = (() => {
    const gl = hostCanvas();
    const h = host(gl);
    h.clear();
    h.checker(110, 10, 40, 30);
    h.checker(110, 60, 40, 50);
    const out = readTopDown(gl);
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    for (let y = 0; y < H; y++) out.set(owned.subarray(y * W * 4, (y * W + 100) * 4), y * W * 4);
    return out;
  })();
  const gl = hostCanvas();
  const h = host(gl);
  h.clear();
  h.checker(110, 10, 40, 30);
  h.scissor(0, 0, 100, H);
  const shared = createSharedRenderer(gl, { smooth: false });
  shared.draw.begin(null, W, H, 1);
  scene(shared.draw);
  shared.draw.end();
  h.checker(110, 60, 40, 50);
  record("shared context: spryte under the host's scissor, host unchanged after", readTopDown(gl), expected);

  // The same into a host framebuffer, which the host then shows.
  const fb = h.framebuffer();
  h.clear();
  h.scissor(0, 0, 100, H);
  shared.target(fb.fbo, W, H);
  shared.draw.begin(null, W, H, 1);
  scene(shared.draw);
  shared.draw.end();
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.disable(gl.SCISSOR_TEST);
  fb.blit();
  record("shared context: into a host framebuffer", readTopDown(gl), owned);
  shared.draw.dispose();
  gl.getExtension("WEBGL_lose_context")?.loseContext();
}

// Context loss on a shared context: the host prevents the default, spryte notes the events and rebuilds at its
// next begin(). Twice: once drawing while lost, once with the loss and restore between two frames.
{
  const gl = hostCanvas();
  const ext = gl.getExtension("WEBGL_lose_context");
  const shared = createSharedRenderer(gl, { smooth: false });
  const frame = () => {
    shared.draw.begin("#102030", W, H, 1);
    busy(shared.draw);
    shared.draw.end();
  };
  frame();
  const event = (name: string) =>
    new Promise<string>((r) => {
      gl.canvas.addEventListener(name, () => r("fired"), { once: true });
      setTimeout(() => r("timed out"), 3000);
    });
  const lost = event("webglcontextlost");
  ext?.loseContext();
  const lostState = await lost;
  let threw = false;
  try {
    frame();
  } catch {
    threw = true;
  }
  const lostSeen = shared.draw.contextLost;
  await new Promise((r) => setTimeout(r, 250));
  const restored = event("webglcontextrestored");
  ext?.restoreContext();
  const restoredState = await restored;
  await new Promise((r) => setTimeout(r, 0));
  frame();
  check(
    "shared context loss: noticed, no throw, recovered",
    !!ext && !threw && lostSeen && !shared.draw.contextLost,
    `lost ${lostState} (seen ${lostSeen}), restored ${restoredState}, contextLost after: ${shared.draw.contextLost}`,
  );
  record("shared context loss: same pixels after restore", readTopDown(gl), await render(busy, "webgl2", 1));
  // No frame between the loss and the restore: isContextLost() is false again by the next begin(), and the old
  // objects are dead. The host engine (or a benchmark's context-loss check) does exactly this.
  const lost2 = event("webglcontextlost");
  ext?.loseContext();
  await lost2;
  await new Promise((r) => setTimeout(r, 0));
  const restored2 = event("webglcontextrestored");
  ext?.restoreContext();
  const restored2State = await restored2;
  await new Promise((r) => setTimeout(r, 0));
  frame();
  check(
    "shared context loss between frames: recovered",
    restored2State === "fired" && !shared.draw.contextLost,
    `restored ${restored2State}, contextLost after: ${shared.draw.contextLost}`,
  );
  record("shared context loss between frames: same pixels after", readTopDown(gl), await render(busy, "webgl2", 1));
  shared.draw.dispose();
  ext?.loseContext();
}

// Static layers: draw.record() once, then draw.replay() under a transform, must put the same pixels on screen as
// drawing the sprites one by one under that transform. Fractional camera offsets and odd tile sizes with origin
// 0.5 are where rounding on the GPU (replay) could part from rounding on the CPU (direct).
{
  // Ten images, so a layer needs two runs of eight textures.
  const tiles = Array.from({ length: 10 }, (_, i) => {
    const c = document.createElement("canvas");
    c.width = 7 + (i % 3);
    c.height = 5 + (i % 2);
    const g = c.getContext("2d") as CanvasRenderingContext2D;
    g.fillStyle = `hsl(${i * 36}, 80%, 55%)`;
    g.fillRect(0, 0, c.width, c.height);
    g.fillStyle = "#000";
    g.fillRect(1, 1, 2, 1);
    return c;
  });
  // `folded`: the moved group with its offset added to x and y instead of translate(). Under a rotated camera,
  // live drawing itself puts sprites under a translate() that follows other sprites through a CPU quad, which
  // differs from the GPU sprite path by a couple of edge pixels (measured: 2 px at scale 2, live against live).
  // Replay always takes the GPU sprite path, so that case compares against the folded drawing.
  const content = (d: Draw, folded = false) => {
    for (let ty = 0; ty < 9; ty++)
      for (let tx = 0; tx < 12; tx++) {
        const t = tiles[(tx * 3 + ty) % tiles.length] as HTMLCanvasElement;
        d.sprite(t, tx * 9, ty * 7, (tx + ty) % 5 === 0 ? {} : { origin: [0, 0] });
      }
    // A moved group inside the recording, and the option mix the sprite cases cover.
    if (folded) {
      for (const [i, [, o]] of cases.entries()) d.sprite(img, 20.25 + i * 12, 33.5, o);
      return;
    }
    d.push();
    d.translate(20.25, 33.5);
    for (const [i, [, o]] of cases.entries()) d.sprite(img, i * 12, 0, o);
    d.pop();
  };
  const cameras: [string, (d: Draw) => void][] = [
    ["integer offset", (d) => d.translate(4, 3)],
    ["fractional offset", (d) => d.translate(-10.6, 3.3)],
    ["half-pixel offset", (d) => d.translate(0.5, -0.5)],
    ["zoom 2", (d) => d.transform(2, 0, 0, 2, -37.25, -11.75)],
    ["rotated camera", (d) => d.transform(0.96, 0.28, -0.28, 0.96, 12, -3)],
  ];
  for (const backend of ["webgl2", "2d"] as const)
    for (const scale of [1, 2])
      for (const [name, camera] of cameras) {
        const scene = (replayed: boolean) => (d: Draw) => {
          d.rect(0, 0, 12, 12, "#fff"); // drawn before: order must hold
          d.push();
          camera(d);
          if (replayed) d.replay(d.record((r) => content(r)));
          else content(d, name === "rotated camera" && backend === "webgl2");
          d.pop();
          d.rect(60, 40, 12, 12, "#f0f"); // drawn after
        };
        record(
          `replay == direct: ${name}, scale ${scale} (${backend})`,
          await render(scene(false), backend, scale),
          await render(scene(true), backend, scale),
        );
      }
  // draw.alpha applies at replay (the layer draws its sprites one by one then), not when recorded.
  for (const backend of ["webgl2", "2d"] as const) {
    const faded = (replayed: boolean) => (d: Draw) => {
      const layer = replayed ? d.record(content) : undefined;
      d.alpha = 0.5;
      if (layer) d.replay(layer);
      else content(d);
      d.alpha = 1;
    };
    record(`replay == direct under draw.alpha (${backend})`, await render(faded(false), backend), await render(faded(true), backend));
  }
  // The same layer replayed twice in one frame, at two places.
  for (const backend of ["webgl2", "2d"] as const) {
    const twice = (replayed: boolean) => (d: Draw) => {
      const layer = replayed ? d.record(content) : undefined;
      for (const x of [0, 40.5]) {
        d.push();
        d.translate(x, 10);
        if (layer) d.replay(layer);
        else content(d);
        d.pop();
      }
    };
    record(`replay twice == direct twice (${backend})`, await render(twice(false), backend), await render(twice(true), backend));
  }
}

// A target refilled with into() every frame and drawn every frame: the previous frame's draw left the target's
// texture on a texture unit, and drawing into it while bound is a feedback loop that WebGL rejects (#118).
{
  type Target = ReturnType<Draw["createTarget"]>;
  const pos1 = new Float32Array([30, 15]);
  const fillRect = (draw: Draw) => draw.rect(0, 0, 16, 16, "#cffb2d");
  const fillPolygon = (draw: Draw) => polygon(draw, [0, 0, 16, 0, 16, 16, 0, 16], "#cffb2d");
  // The image first puts the target on unit 1, which a batch of one texture doesn't rebind.
  const afterImage = (draw: Draw, t: Target) => {
    draw.sprite(img, 4, 4);
    draw.sprite(t, 30, 15, { origin: [0, 0] });
  };
  const alone = (draw: Draw) => draw.rect(30, 15, 16, 16, "#cffb2d");
  const withImage = (draw: Draw) => {
    draw.sprite(img, 4, 4);
    alone(draw);
  };
  for (const [how, fill, show, direct] of [
    ["sprite after an image, refilled by a rect", fillRect, afterImage, withImage],
    ["sprite after an image, refilled by a polygon", fillPolygon, afterImage, withImage],
    ["sprite, refilled by a polygon", fillPolygon, (draw: Draw, t: Target) => draw.sprite(t, 30, 15, { origin: [0, 0] }), alone],
    ["sprites, refilled by a polygon", fillPolygon, (draw: Draw, t: Target) => draw.sprites(t, pos1, 1, { origin: [0, 0] }), alone],
  ] as const) {
    const frames = async (n: number): Promise<{ pixels: Uint8Array; error: number }> => {
      const canvas = document.createElement("canvas");
      canvas.width = W;
      canvas.height = H;
      const draw = createRenderer(canvas, { backend: "webgl2", smooth: false });
      await draw.ready;
      draw.resize(W, H);
      const t = draw.createTarget(16, 16);
      const raw = draw.raw;
      if (raw.kind !== "webgl2") throw new Error("expected webgl2");
      let error = 0;
      for (let i = 0; i < n; i++) {
        draw.begin("#102030", W / 2, H / 2, 2);
        draw.into(t, () => fill(draw));
        show(draw, t);
        draw.end();
        error ||= raw.gl.getError();
      }
      const pixels = new Uint8Array(W * H * 4);
      raw.gl.readPixels(0, 0, W, H, raw.gl.RGBA, raw.gl.UNSIGNED_BYTE, pixels);
      draw.dispose();
      raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
      return { pixels, error };
    };
    const thrice = await frames(3);
    const expected = await render(direct);
    check(`into(t) every frame, drawing t with ${how}: no GL error`, thrice.error === 0, `0x${thrice.error.toString(16)}`);
    record(`into(t) every frame, drawing t with ${how} == drawn directly`, flipRows(thrice.pixels), expected);
  }
}

// The same loop under blendSpace "linear": each frame is drawn into a framebuffer whose texture end() samples to
// present it. A frame of shapes only (no batch unit rebound) drew into it while it was still bound.
{
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const draw = createRenderer(canvas, { backend: "webgl2", smooth: false, blendSpace: "linear" });
  await draw.ready;
  draw.resize(W, H);
  const raw = draw.raw;
  let error = 0;
  const pixel = new Uint8Array(4);
  if (raw.kind === "webgl2") {
    for (let i = 0; i < 3; i++) {
      draw.begin("#102030", W / 2, H / 2, 2);
      polygon(draw, [0, 0, 16, 0, 16, 16, 0, 16], "#cffb2d");
      draw.end();
      error ||= raw.gl.getError();
    }
    // Inside the polygon: 8, 8 in the view is 16, 16 on the canvas, read from the bottom row up.
    raw.gl.readPixels(16, H - 17, 1, 1, raw.gl.RGBA, raw.gl.UNSIGNED_BYTE, pixel);
  }
  draw.dispose();
  if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
  check("frames of shapes only under blendSpace linear: no GL error", error === 0, `0x${error.toString(16)}`);
  check("frames of shapes only under blendSpace linear: the shape is drawn", pixel[1] > 240, `${pixel.join(",")}`);
}

// Each batch uploads into fresh storage: cutting a frame into many more batches, over several frames and past a
// full batch of 16,384, draws the same pixels.
{
  const frames = async (extraBreaks: boolean): Promise<Uint8Array> => {
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const draw = createRenderer(canvas, { backend: "webgl2", smooth: false });
    await draw.ready;
    draw.resize(W, H);
    const out = new Uint8Array(W * H * 4);
    for (let f = 0; f < 3; f++) {
      draw.begin("#102030", W / 2, H / 2, 2);
      const n = f === 1 ? 40_000 : 3_000;
      const group = (from: number) => {
        for (let i = from; i < Math.min(n, from + 25); i++) {
          if (i % 50 === 0) draw.blend(i % 100 === 0 ? "add" : "normal");
          draw.sprite(img, (i * 7.3 + f * 3) % 80, (i * 3.1) % 60, { alpha: 0.5, tint: i % 3 ? "#fff" : "#f80" });
        }
      };
      // A clip of the whole view changes no pixel, but setting and clearing it ends the batch.
      for (let i = 0; i < n; i += 25) {
        if (extraBreaks) draw.clip(0, 0, W / 2, H / 2, () => group(i));
        else group(i);
      }
      draw.blend("normal");
      draw.end();
    }
    const raw = draw.raw;
    if (raw.kind === "webgl2") raw.gl.readPixels(0, 0, W, H, raw.gl.RGBA, raw.gl.UNSIGNED_BYTE, out);
    draw.dispose();
    if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
    return flipRows(out);
  };
  record("a frame cut into 1,600 more batches draws the same, over three frames (webgl2)", await frames(false), await frames(true));
}

// depth() (ADR 0020): scenes drawn out of order against the depth buffer match the same scenes in painter's order.
{
  /** A scene on a fresh canvas with these renderer options, read back top-down. */
  const renderWith = async (opts: RendererOptions, scene: (draw: Draw) => void): Promise<Uint8Array> => {
    const canvas = document.createElement("canvas");
    canvas.width = W;
    canvas.height = H;
    const draw = createRenderer(canvas, { backend: "webgl2", smooth: false, ...opts });
    await draw.ready;
    draw.resize(W, H);
    draw.begin("#102030", W / 2, H / 2, 2);
    scene(draw);
    draw.end();
    const raw = draw.raw;
    const out = new Uint8Array(W * H * 4);
    if (raw.kind === "webgl2") raw.gl.readPixels(0, 0, W, H, raw.gl.RGBA, raw.gl.UNSIGNED_BYTE, out);
    draw.dispose();
    if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
    return flipRows(out);
  };
  const at = (px: Uint8Array, x: number, y: number) => Array.from(px.subarray((y * W + x) * 4, (y * W + x) * 4 + 4));
  // A plus sign: opaque arms, fully transparent corners, so cutout and blending agree pixel for pixel.
  const plus = document.createElement("canvas");
  plus.width = 10;
  plus.height = 10;
  const g = plus.getContext("2d") as CanvasRenderingContext2D;
  g.fillStyle = "#fff";
  g.fillRect(3, 0, 4, 10);
  g.fillRect(0, 3, 10, 4);
  // A solid square for opaque mode.
  const square = document.createElement("canvas");
  square.width = 8;
  square.height = 8;
  const sg = square.getContext("2d") as CanvasRenderingContext2D;
  sg.fillStyle = "#fff";
  sg.fillRect(0, 0, 8, 8);
  const range = { range: [0, 10] as const };

  // Cutout drawn nearest first, then a blended pane behind a box.
  const painter = await renderWith({}, (d) => {
    d.sprite(plus, 20, 20, { tint: "#e23" }); // far
    d.sprite(plus, 24, 24, { tint: "#cffb2d" }); // near
    d.sprite(plus, 40, 22, { tint: "#38f", alpha: 0.5 }); // glass, behind the box below
    d.sprite(plus, 44, 24, { tint: "#fc0" }); // box
    d.rect(0, 0, 80, 8, "#ffffff80"); // after depth: blends as usual
  });
  const cutFirst = await renderWith({ depth: true }, (d) => {
    depth(d, "cutout", range, () => {
      d.sprite(plus, 24, 24, { tint: "#cffb2d", depth: 2 });
      d.sprite(plus, 44, 24, { tint: "#fc0", depth: 2 });
      d.sprite(plus, 20, 20, { tint: "#e23", depth: 1 });
    });
    depth(d, "blend", range, () => d.sprite(plus, 40, 22, { tint: "#38f", alpha: 0.5, depth: 1 }));
    d.rect(0, 0, 80, 8, "#ffffff80");
  });
  record("depth(): cutout nearest first and a blended pane behind == painter's order (webgl2)", painter, cutFirst);

  // Opaque mode, nearest first, and equal depths keep call order.
  const solid = (d: Draw, near: boolean) => {
    if (near) {
      d.sprite(square, 30, 30, { tint: "#38f", depth: 3 });
      d.sprite(square, 26, 26, { tint: "#e23", depth: 1 });
      d.sprite(square, 50, 30, { tint: "#fc0", depth: 2 });
      d.sprite(square, 54, 33, { tint: "#cffb2d", depth: 2 });
    } else {
      d.sprite(square, 26, 26, { tint: "#e23" });
      d.sprite(square, 30, 30, { tint: "#38f" });
      d.sprite(square, 50, 30, { tint: "#fc0" });
      d.sprite(square, 54, 33, { tint: "#cffb2d" });
    }
  };
  record(
    "depth(): opaque nearest first, ties in call order == painter's order (webgl2)",
    await renderWith({}, (d) => solid(d, false)),
    await renderWith({ depth: true }, (d) => depth(d, "opaque", range, () => solid(d, true))),
  );

  // Cutout keeps pixels at half alpha and up at full alpha, and drops the rest.
  record(
    "depth(): cutout draws alpha 0.75 at full alpha and drops alpha 0.4 (webgl2)",
    await renderWith({}, (d) => d.sprite(plus, 30, 30, { tint: "#e23" })),
    await renderWith({ depth: true }, (d) =>
      depth(d, "cutout", range, () => {
        d.sprite(plus, 30, 30, { tint: "#e23", alpha: 0.75 });
        d.sprite(plus, 50, 30, { tint: "#38f", alpha: 0.4 });
      }),
    ),
  );

  // Rects and text without a depth sit at the block's `at`.
  record(
    "depth(): a rect at the block's at hides a sprite drawn later behind it (webgl2)",
    await renderWith({}, (d) => {
      d.sprite(square, 40, 30, { tint: "#38f" });
      d.rect(30, 26, 20, 8, "#e23");
    }),
    await renderWith({ depth: true }, (d) =>
      depth(d, "opaque", { range: [0, 10], at: 5 }, () => {
        d.rect(30, 26, 20, 8, "#e23");
        d.sprite(square, 40, 30, { tint: "#38f", depth: 2 });
      }),
    ),
  );

  // draw.sprites: per-copy depths, and options.depth for every copy.
  const xy = new Float32Array([20, 20, 24, 24, 28, 28]);
  record(
    "depth(): draw.sprites with each.depth nearest first == painter's order (webgl2)",
    await renderWith({}, (d) => {
      d.sprites(square, new Float32Array([20, 20]), 1, { tint: "#fc0" });
      d.sprites(square, new Float32Array([24, 24]), 1, { tint: "#e23" });
      d.sprites(square, new Float32Array([28, 28]), 1, { tint: "#38f" });
      d.sprite(square, 50, 30, { tint: "#38f" });
      d.sprites(square, new Float32Array([54, 33]), 1, { tint: "#cffb2d" });
    }),
    await renderWith({ depth: true }, (d) =>
      depth(d, "opaque", range, () => {
        d.sprites(square, xy, 3, { tint: "#fc0" }, { depth: new Float32Array([1, 2, 3]) });
        d.sprites(square, new Float32Array(xy.subarray(2, 4)), 1, { tint: "#e23", depth: 2 });
        d.sprites(square, new Float32Array(xy.subarray(4, 6)), 1, { tint: "#38f", depth: 3 });
        d.sprites(square, new Float32Array([54, 33]), 1, { tint: "#cffb2d", depth: 6 });
        d.sprite(square, 50, 30, { tint: "#38f", depth: 4 });
      }),
    ),
  );

  // A recorded layer keeps its depths.
  record(
    "depth(): a replayed layer keeps its recorded depths (webgl2)",
    await renderWith({}, (d) => {
      d.sprite(square, 26, 26, { tint: "#e23" });
      d.sprite(square, 30, 30, { tint: "#38f" });
      d.sprite(square, 34, 34, { tint: "#fc0" });
    }),
    await renderWith({ depth: true }, (d) => {
      const layer = d.record((r) => {
        r.sprite(square, 30, 30, { tint: "#38f", depth: 2, origin: [0.5, 0.5] });
        r.sprite(square, 26, 26, { tint: "#e23", depth: 1, origin: [0.5, 0.5] });
      });
      depth(d, "opaque", range, () => {
        d.sprite(square, 34, 34, { tint: "#fc0", depth: 3 });
        d.replay(layer);
      });
      layer.dispose();
    }),
  );

  // Per-pixel depth from a custom shader's depth(): the bar's left half in front of a square, its right half behind.
  const split = new Shader(`vec4 effect(vec4 color, highp vec2 uv) { return source(uv) * color; }
highp float depth(highp float d, highp vec2 uv) { return d + (frameUv().x < 0.5 ? 1.0 : -1.0); }`);
  const px = await renderWith({ depth: true }, (d) => {
    depth(d, "opaque", range, () => {
      d.withShader(split, () => d.sprite(plus, 40, 30, { tint: "#e23", scaleX: 4, scaleY: 0.6, depth: 5 }));
      d.sprite(plus, 40, 30, { tint: "#38f", scaleX: 2.4, scaleY: 0.6, depth: 5 });
    });
  });
  // At scale 2 the bar spans canvas x 40..120 and the square 56..104, both around canvas y 60.
  const left = at(px, 62, 60);
  const right = at(px, 98, 60);
  check(
    "depth(): a shader's depth() puts the bar's left half in front (red) and its right half behind (blue)",
    (left[0] as number) > 200 && (left[2] as number) < 80 && (right[2] as number) > 200 && (right[0] as number) < 120,
    `${left} / ${right}`,
  );

  // Depth inside a render target made with { depth: "buffer" }, drawn twice so the second pass starts cleared.
  const inTarget = (withDepth: boolean) => (d: Draw) => {
    const t = d.createTarget(80, 60, withDepth ? { depth: "buffer", depthBits: 16 } : {});
    for (let pass = 0; pass < 2; pass++)
      d.into(t, () => {
        if (withDepth)
          depth(d, "opaque", range, () => {
            d.sprite(square, 34, 34, { tint: "#fc0", depth: 3 });
            d.sprite(square, 30, 30, { tint: "#38f", depth: 2 });
            d.sprite(square, 26, 26, { tint: "#e23", depth: 1 });
          });
        else {
          d.sprite(square, 26, 26, { tint: "#e23" });
          d.sprite(square, 30, 30, { tint: "#38f" });
          d.sprite(square, 34, 34, { tint: "#fc0" });
        }
      });
    d.sprite(t, 40, 30);
    d.disposeTarget(t);
  };
  record(
    "depth(): inside a target with a 16-bit depth buffer == painter's order (webgl2)",
    await renderWith({}, inTarget(false)),
    await renderWith({ depth: true }, inTarget(true)),
  );

  // Linear blending: the sRGB framebuffer gets the depth buffer.
  record(
    "depth(): under blendSpace linear == painter's order (webgl2)",
    await renderWith({ blendSpace: "linear" }, (d) => solid(d, false)),
    await renderWith({ blendSpace: "linear", depth: true }, (d) => depth(d, "opaque", range, () => solid(d, true))),
  );

  // mask() inside a block: what it wraps draws in call order, then composites at `at`, behind a nearer sprite.
  record(
    "depth(): a mask inside a block composites at the block's at (webgl2)",
    await renderWith({}, (d) => {
      mask(
        d,
        () => d.rect(20, 20, 40, 30, "#fff"),
        () => {
          d.sprite(square, 30, 30, { tint: "#e23" });
          d.sprite(square, 34, 32, { tint: "#fc0" });
        },
      );
      d.sprite(square, 40, 34, { tint: "#38f" });
    }),
    await renderWith({ depth: true }, (d) =>
      depth(d, "cutout", { range: [0, 10], at: 1 }, () => {
        d.sprite(square, 40, 34, { tint: "#38f", depth: 5 });
        mask(
          d,
          () => d.rect(20, 20, 40, 30, "#fff"),
          () => {
            d.sprite(square, 30, 30, { tint: "#e23" });
            d.sprite(square, 34, 32, { tint: "#fc0" });
          },
        );
      }),
    ),
  );

  // Canvas 2D: the block runs in call order.
  record(
    "depth(): on Canvas 2D a block draws in call order (2d)",
    await render((d) => solid(d, true), "2d"),
    await render((d) => depth(d, "opaque", range, () => solid(d, true)), "2d"),
  );

  // Refusals: no depth buffer, shared mode, inside mask(), a range the wrong way round.
  const throws = (fn: () => void) => {
    try {
      fn();
      return false;
    } catch {
      return true;
    }
  };
  {
    const c = document.createElement("canvas");
    const d = createRenderer(c, { backend: "webgl2" });
    d.begin("#000", 10, 10, 1);
    const noBuffer = throws(() => depth(d, "opaque", range, () => {}));
    const insideMask = throws(() =>
      mask(
        d,
        () => d.rect(0, 0, 5, 5, "#fff"),
        () => depth(d, "opaque", range, () => {}),
      ),
    );
    d.end();
    const raw = d.raw;
    d.dispose();
    if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
    const c2 = document.createElement("canvas");
    const d2 = createRenderer(c2, { backend: "webgl2", depth: true });
    d2.begin("#000", 10, 10, 1);
    const backwards = throws(() => depth(d2, "opaque", { range: [5, 1] }, () => {}));
    // The renderer still draws after a refusal.
    depth(d2, "opaque", range, () => d2.rect(0, 0, 10, 10, "#fff"));
    d2.end();
    const raw2 = d2.raw;
    d2.dispose();
    if (raw2.kind === "webgl2") raw2.gl.getExtension("WEBGL_lose_context")?.loseContext();
    const gl = hostCanvas();
    const shared = createSharedRenderer(gl, { smooth: false });
    shared.draw.begin(null, W, H, 1);
    const inShared = throws(() => depth(shared.draw, "opaque", range, () => {}));
    shared.draw.end();
    gl.getExtension("WEBGL_lose_context")?.loseContext();
    check(
      "depth() throws without a depth buffer, inside mask(), with a backwards range and in shared mode",
      noBuffer && insideMask && backwards && inShared,
      `${noBuffer} ${insideMask} ${backwards} ${inShared}`,
    );
  }

  const bits = (opts: RendererOptions) => {
    const c = document.createElement("canvas");
    const d = createRenderer(c, { backend: "webgl2", ...opts });
    const raw = d.raw;
    const n = raw.kind === "webgl2" ? (raw.gl.getParameter(raw.gl.DEPTH_BITS) as number) : -1;
    d.dispose();
    if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
    return n;
  };
  const none = bits({});
  const some = bits({ depth: true });
  const linear = bits({ depth: true, blendSpace: "linear" });
  check(
    "the canvas has a depth buffer only with depth: true, and under linear blending its framebuffer has it instead",
    none === 0 && some >= 16 && linear === 0,
    `${none} / ${some} / ${linear} bits`,
  );
}

// draw.external: raw GL between two sprites lands in draw order, and spryte draws on afterwards. Then a texture
// rendered by raw GL into a framebuffer, lent with flipY, draws the right way up.
{
  const canvas = document.createElement("canvas");
  canvas.width = W;
  canvas.height = H;
  const draw = createRenderer(canvas, { backend: "webgl2", smooth: false });
  await draw.ready;
  draw.resize(W, H);
  const raw = draw.raw;
  const px = new Uint8Array(W * H * 4);
  let error = 0;
  if (raw.kind === "webgl2") {
    const gl = raw.gl;
    const shader = (type: number, src: string) => {
      const s = gl.createShader(type) as WebGLShader;
      gl.shaderSource(s, src);
      gl.compileShader(s);
      return s;
    };
    const program = gl.createProgram() as WebGLProgram;
    gl.attachShader(program, shader(gl.VERTEX_SHADER, "#version 300 es\nin vec2 p; void main() { gl_Position = vec4(p, 0, 1); }"));
    gl.attachShader(
      program,
      shader(gl.FRAGMENT_SHADER, "#version 300 es\nprecision mediump float; uniform vec4 c; out vec4 o; void main() { o = c; }"),
    );
    gl.linkProgram(program);
    const buffer = gl.createBuffer();
    const vao = gl.createVertexArray();
    // Fill clip-space rectangle x0..x1, y0..y1 with colour c, on whatever is bound.
    const fill = (x0: number, y0: number, x1: number, y1: number, c: number[]) => {
      gl.useProgram(program);
      gl.bindVertexArray(vao);
      gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
      gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([x0, y0, x1, y0, x0, y1, x1, y1]), gl.STREAM_DRAW);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
      gl.disable(gl.BLEND);
      gl.uniform4fv(gl.getUniformLocation(program, "c"), c);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    };
    gl.bindAttribLocation(program, 0, "p");
    gl.linkProgram(program);
    // A 4 x 4 texture whose top half (as rendered, y up) is red and bottom half blue.
    const tex = gl.createTexture() as WebGLTexture;
    gl.bindTexture(gl.TEXTURE_2D, tex);
    gl.texStorage2D(gl.TEXTURE_2D, 1, gl.RGBA8, 4, 4);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    const fbo = gl.createFramebuffer();
    const view = new ExternalTexture();
    draw.begin("#000", W, H, 1);
    draw.rect(0, 0, 20, 20, "#00ff00");
    draw.external((r) => {
      if (r.kind !== "webgl2") return;
      gl.bindFramebuffer(gl.FRAMEBUFFER, fbo);
      gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
      gl.viewport(0, 0, 4, 4);
      fill(-1, 0, 1, 1, [1, 0, 0, 1]);
      fill(-1, -1, 1, 0, [0, 0, 1, 1]);
      gl.bindFramebuffer(gl.FRAMEBUFFER, null);
      gl.viewport(0, 0, W, H);
      // Over the right half of the green square and past it: x 10..30 of 160, y 0..20 of 120 from the top.
      fill(10 / 80 - 1, 1 - 20 / 60, 30 / 80 - 1, 1, [1, 1, 1, 1]);
    });
    draw.rect(25, 0, 20, 20, "#ff00ff");
    draw.lend(view, tex, 4, 4, { flipY: true });
    draw.sprite(view, 60, 0, { origin: [0, 0], scaleX: 5, scaleY: 5 });
    draw.end();
    error = gl.getError();
    gl.readPixels(0, 0, W, H, gl.RGBA, gl.UNSIGNED_BYTE, px);
  }
  draw.dispose();
  if (raw.kind === "webgl2") raw.gl.getExtension("WEBGL_lose_context")?.loseContext();
  // readPixels rows run bottom up.
  const at = (x: number, y: number) => Array.from(px.subarray(((H - 1 - y) * W + x) * 4, ((H - 1 - y) * W + x) * 4 + 3)).join(",");
  const got = [at(5, 10), at(15, 10), at(27, 10), at(35, 10), at(70, 2), at(70, 17)];
  const want = ["0,255,0", "255,255,255", "255,0,255", "255,0,255", "255,0,0", "0,0,255"];
  check(
    "draw.external draws in order between sprites, and a lent flipY texture is upright",
    error === 0 && got.join(" ") === want.join(" "),
    got.join(" "),
  );
}

(window as unknown as { __checks: unknown }).__checks = results;
