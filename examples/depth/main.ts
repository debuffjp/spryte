// depth() benchmark (ADR 0020): one isometric scene drawn several ways, timed on the device it runs on.
//
// "today" sorts every sprite on the CPU each frame and blends everything, as spryte games do now. The depth
// variants draw in spawn order and let the depth buffer decide what's in front: opaque ground, cutout boxes
// and walkers (discard below alpha 0.5), then translucent glass that is tested but not written. "perpixel"
// gives boxes exact per-pixel depth from a custom shader's depth() function. "interleaved" switches mode
// around every glass pane instead of grouping them, and "flushes" breaks today's batch as often with blend switches
// and no depth, to tell the cost of depth state from the cost of batch breaks. "unused" is today with a depth buffer nobody reads, and
// "nodiscard" draws the cutouts without discard: it looks wrong on purpose and only isolates discard's cost.
//
// Two loads. "res" raises the canvas's resolution, as the spike did. "fill" keeps the screen's resolution and
// draws the city's sprites several times over at the same depth, raised until "today" misses the display's
// refresh: equal depths pass LEQUAL, so every copy is shaded, tested and written, and the cost of depth, discard
// and per-pixel depth shows instead of hiding under the refresh.
import { createRenderer, type Draw, depth, gpuTimer, Shader, spriteOptions } from "spryte";

type Variant = "today" | "unused" | "flushes" | "depth" | "perpixel" | "interleaved" | "nodiscard";
const VARIANTS: Variant[] = ["today", "unused", "flushes", "depth", "perpixel", "interleaved", "nodiscard"];
const NOTES: Record<Variant, string> = {
  today: "CPU sort, blend all, no depth buffer",
  unused: "today + an unused depth buffer",
  flushes: "today + a blend switch around each pane (no depth)",
  depth: "depth: opaque, cutout, blend; no sort",
  perpixel: "depth + per-pixel box depth (gl_FragDepth)",
  interleaved: "depth, mode switch around each pane",
  nodiscard: "depth without discard (looks wrong)",
};

const TILE_W = 32; // a cell's diamond is 32 x 16 world pixels
const UNIT_H = 16; // world pixels per unit of height

// ---- art, made at runtime so the example has no assets -------------------------------------------------

function canvas(w: number, h: number): [OffscreenCanvas, OffscreenCanvasRenderingContext2D] {
  const c = new OffscreenCanvas(w, h);
  return [c, c.getContext("2d") as OffscreenCanvasRenderingContext2D];
}

/** An upright 1 x 1 box `units` tall: top, left and right faces, its near bottom corner at the bottom centre. */
function boxArt(units: number): OffscreenCanvas {
  const hp = units * UNIT_H;
  const [c, g] = canvas(TILE_W, 16 + hp);
  const poly = (fill: string, pts: number[]) => {
    g.fillStyle = fill;
    g.beginPath();
    g.moveTo(pts[0] as number, pts[1] as number);
    for (let i = 2; i < pts.length; i += 2) g.lineTo(pts[i] as number, pts[i + 1] as number);
    g.closePath();
    g.fill();
  };
  poly("#f4f1ea", [16, 0, 32, 8, 16, 16, 0, 8]); // top
  poly("#c9c3b6", [0, 8, 16, 16, 16, 16 + hp, 0, 8 + hp]); // left (y = y1 face)
  poly("#8f897d", [16, 16, 32, 8, 32, 8 + hp, 16, 16 + hp]); // right (x = x1 face)
  g.fillStyle = "#00000022";
  for (let y = 12; y < 8 + hp; y += 8) g.fillRect(3, y, 10, 2); // windows, so faces read as faces
  return c;
}

function walkerArt(): OffscreenCanvas {
  const [c, g] = canvas(8, 20);
  g.fillStyle = "#ffffff";
  g.fillRect(1, 6, 6, 9); // body
  g.fillRect(2, 15, 2, 5); // legs
  g.fillRect(4, 15, 2, 5);
  g.beginPath();
  g.arc(4, 3, 3, 0, Math.PI * 2);
  g.fill();
  return c;
}

/** A pane on a plane of constant x, one cell long and two units tall. */
function glassArt(): OffscreenCanvas {
  const [c, g] = canvas(16, 8 + 2 * UNIT_H);
  g.fillStyle = "#9fe3ff";
  g.beginPath();
  g.moveTo(0, 8);
  g.lineTo(16, 0);
  g.lineTo(16, 2 * UNIT_H);
  g.lineTo(0, 8 + 2 * UNIT_H);
  g.closePath();
  g.fill();
  return c;
}

const BOXES = [1, 2, 3, 4].map(boxArt);
const WALKER = walkerArt();
const GLASS = glassArt();
const [GROUND] = canvas(4, 4);
(GROUND.getContext("2d") as OffscreenCanvasRenderingContext2D).fillStyle = "#3d5a46";
(GROUND.getContext("2d") as OffscreenCanvasRenderingContext2D).fillRect(0, 0, 4, 4);
const TINTS = ["#ffffff", "#ffd9c2", "#c8e6ff", "#d8f5c8", "#f0d0ff"];

// Exact depth for an upright box, per pixel: the nearest of its right face (x = x1), left face (y = y1) and top.
// Depth is the view x + y of the surface point; frameUv() runs 0..1 across the box's art, top to bottom.
const boxDepth = new Shader(`
vec4 effect(vec4 color, highp vec2 uv) {
  return source(uv) * color;
}
highp float depth(highp float d, highp vec2 uv) {
  highp vec2 f = frameUv();
  highp float side = -abs(2.0 * f.x - 1.0);
  highp float hp = user();
  highp float top = ((f.y - 1.0) * (16.0 + hp) + hp) / 8.0;
  return d + min(side, top);
}`);

// ---- the scene ---------------------------------------------------------------------------------------

interface Scene {
  grid: number;
  boxes: Float32Array; // x1, y1 (near corner), height units, tint
  walkers: Float32Array; // x, y, dx, dy
  panes: Float32Array; // x (plane), y (start)
}

function rng(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

/** `n` boxes on a grid whose every third row and column is a street; walkers and glass live on the streets. */
function makeScene(n: number): Scene {
  const r = rng(7);
  const grid = Math.max(9, Math.ceil(Math.sqrt((n / 0.45) * 1.5)));
  const cells: number[] = [];
  for (let x = 0; x < grid; x++) for (let y = 0; y < grid; y++) if (x % 3 !== 0 && y % 3 !== 0) cells.push(x * grid + y);
  for (let i = cells.length - 1; i > 0; i--) {
    const j = Math.floor(r() * (i + 1));
    [cells[i], cells[j]] = [cells[j] as number, cells[i] as number];
  }
  const count = Math.min(n, cells.length);
  const boxes = new Float32Array(count * 4);
  for (let i = 0; i < count; i++) {
    const cell = cells[i] as number;
    boxes.set([Math.floor(cell / grid) + 1, (cell % grid) + 1, 1 + Math.floor(r() * r() * 4), Math.floor(r() * TINTS.length)], i * 4);
  }
  const nw = Math.max(8, Math.round(count / 3));
  const walkers = new Float32Array(nw * 4);
  for (let i = 0; i < nw; i++) {
    const lane = 3 * Math.floor(r() * Math.ceil(grid / 3)) + 0.5;
    const along = r() * grid;
    const speed = (0.4 + r() * 0.8) * (r() < 0.5 ? -1 : 1);
    walkers.set(r() < 0.5 ? [lane, along, 0, speed] : [along, lane, speed, 0], i * 4);
  }
  const np = Math.max(4, Math.round(count / 12));
  const panes = new Float32Array(np * 2);
  for (let i = 0; i < np; i++) panes.set([3 * Math.floor(r() * Math.ceil(grid / 3)) + 1, Math.floor(r() * grid)], i * 2);
  return { grid, boxes, walkers, panes };
}

function step(s: Scene, dt: number): void {
  const w = s.walkers;
  for (let i = 0; i < w.length; i += 4) {
    w[i] = ((((w[i] as number) + (w[i + 2] as number) * dt) % s.grid) + s.grid) % s.grid;
    w[i + 1] = ((((w[i + 1] as number) + (w[i + 3] as number) * dt) % s.grid) + s.grid) % s.grid;
  }
}

// ---- drawing -------------------------------------------------------------------------------------------

const o = spriteOptions({ origin: [0.5, 1] });
const sx = (x: number, y: number) => (x - y) * (TILE_W / 2);
const sy = (x: number, y: number) => (x + y) * 8;

function drawBox(draw: Draw, s: Scene, i: number): void {
  const b = s.boxes;
  const x = b[i * 4] as number;
  const y = b[i * 4 + 1] as number;
  const units = b[i * 4 + 2] as number;
  o.depth = x + y;
  o.user = units * UNIT_H;
  o.tint = TINTS[b[i * 4 + 3] as number];
  draw.sprite(BOXES[units - 1] as OffscreenCanvas, sx(x, y), sy(x, y), o);
}

function drawWalker(draw: Draw, s: Scene, i: number): void {
  const w = s.walkers;
  const x = w[i * 4] as number;
  const y = w[i * 4 + 1] as number;
  o.depth = x + y;
  o.user = 0;
  o.tint = i % 2 ? "#ffcf4a" : "#ff6aa0";
  draw.sprite(WALKER, sx(x, y), sy(x, y), o);
}

function drawPane(draw: Draw, s: Scene, i: number): void {
  const x = s.panes[i * 2] as number;
  const y = (s.panes[i * 2 + 1] as number) + 1;
  o.depth = x + y - 0.5; // the pane's middle; a constant is enough for a test-only pass
  o.user = 0;
  o.tint = undefined;
  o.alpha = 0.4;
  draw.sprite(GLASS, sx(x, y) + 8, sy(x, y) - 4, o);
  o.alpha = undefined;
}

/** Painter's order for "today": every item's key, sorted each frame as a game would. */
const order: number[] = [];
const keys: number[] = [];
function sortKeys(s: Scene): void {
  const nb = s.boxes.length / 4;
  const nw = s.walkers.length / 4;
  const np = s.panes.length / 2;
  order.length = nb + nw + np;
  keys.length = order.length;
  for (let i = 0; i < nb; i++) keys[i] = (s.boxes[i * 4] as number) + (s.boxes[i * 4 + 1] as number) - 1;
  for (let i = 0; i < nw; i++) keys[nb + i] = (s.walkers[i * 4] as number) + (s.walkers[i * 4 + 1] as number);
  for (let i = 0; i < np; i++) keys[nb + nw + i] = (s.panes[i * 2] as number) + (s.panes[i * 2 + 1] as number) + 0.5;
  for (let i = 0; i < order.length; i++) order[i] = i;
  order.sort((a, b) => (keys[a] as number) - (keys[b] as number));
}

/** Draw the city: `layers` copies of every sprite (the fill load), the ground once. */
function drawScene(draw: Draw, s: Scene, v: Variant, w: number, h: number, layers = 1): void {
  const range = { range: [-4, 2 * s.grid + 8] as [number, number] };
  const lo = -4;
  const ground = () => {
    o.depth = lo;
    o.tint = undefined;
    o.origin = [0, 0];
    draw.sprite(GROUND, 0, 0, { origin: [0, 0], scaleX: w / 4, scaleY: h / 4, depth: lo });
    o.origin = [0.5, 1];
  };
  // Fit the whole grid on screen, centred.
  const gw = s.grid * TILE_W;
  const gh = s.grid * 16 + 4 * UNIT_H;
  const zoom = Math.min(w / gw, h / gh) * 0.98;
  const camera = () => {
    draw.translate(w / 2, (h - gh * zoom) / 2 + 4 * UNIT_H * zoom);
    draw.scale(zoom);
  };
  const nb = s.boxes.length / 4;
  const nw = s.walkers.length / 4;
  const np = s.panes.length / 2;

  if (v === "today" || v === "unused" || v === "flushes") {
    ground();
    sortKeys(s);
    draw.push();
    camera();
    for (const i of order)
      for (let k = 0; k < layers; k++) {
        if (i < nb) drawBox(draw, s, i);
        else if (i < nb + nw) drawWalker(draw, s, i - nb);
        else if (v === "flushes") {
          // As many batch breaks as "interleaved", with no depth involved: isolates what the breaks cost.
          draw.blend("add");
          drawPane(draw, s, i - nb - nw);
          draw.blend("normal");
        } else drawPane(draw, s, i - nb - nw);
      }
    draw.pop();
    return;
  }

  depth(draw, "opaque", range, ground);
  draw.push();
  camera();
  const solid = v === "nodiscard" ? "opaque" : "cutout";
  depth(draw, solid, range, () => {
    for (let k = 0; k < layers; k++) {
      if (v === "perpixel")
        draw.withShader(boxDepth, () => {
          for (let i = 0; i < nb; i++) drawBox(draw, s, i);
        });
      else
        for (let i = 0; i < nb; i++) {
          drawBox(draw, s, i);
          if (v === "interleaved" && i % Math.max(1, Math.floor(nb / np)) === 0) {
            const p = Math.floor(i / Math.max(1, Math.floor(nb / np)));
            if (p < np) depth(draw, "blend", range, () => drawPane(draw, s, p));
          }
        }
      for (let i = 0; i < nw; i++) drawWalker(draw, s, i);
    }
  });
  if (v !== "interleaved")
    depth(draw, "blend", range, () => {
      for (let k = 0; k < layers; k++) for (let i = 0; i < np; i++) drawPane(draw, s, i);
    });
  draw.pop();
}

// ---- running and timing --------------------------------------------------------------------------------
//
// The question is what depth costs the GPU, so the load has to be the GPU's. The box count stays modest (the
// JavaScript per frame stays small) and the canvas renders at a multiple of the screen's resolution, raised until
// "today" misses the display's refresh: every variant then runs with the GPU as the bottleneck.

const stage = document.getElementById("stage") as HTMLDivElement;
const status = document.getElementById("status") as HTMLDivElement;
const table = document.getElementById("results") as HTMLTableElement;
const env = document.getElementById("env") as HTMLPreElement;
const pick = document.getElementById("variant") as HTMLSelectElement;
pick.innerHTML = VARIANTS.map((v) => `<option value="${v}">${v}: ${NOTES[v]}</option>`).join("");

const params = new URLSearchParams(location.search);
const BOXES_AT = Number(params.get("n")) || 1500;
/** The fill load's city: fewer boxes, so each covers more of the screen, drawn `layers` times. */
const FILL_BOXES = Number(params.get("fn")) || 300;
/** The variants the fill load runs: the ones whose GPU cost is the question. */
const FILL_VARIANTS: Variant[] = ["today", "unused", "depth", "perpixel", "nodiscard"];

let stop: (() => void) | undefined;
let gpuName = "";
let pixels = "";

interface Stats {
  variant: Variant;
  /** "res 2x" or "fill 8x": which load, and how much of it. */
  load: string;
  frame: number;
  p95: number;
  js: number;
  gpu: number | undefined;
  draws: number;
  error?: string;
}

const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? Number.NaN;
const p95 = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)] ?? Number.NaN;

/**
 * Show variant `v` with `n` boxes, the canvas at `res` times the screen's resolution. With `seconds`, time it after
 * a one-second warm-up and resolve the stats; a failure resolves with its message instead of stopping the run.
 */
function show(v: Variant, n: number, seconds = 0, res = 1, layers = 1): Promise<Stats> {
  const load = layers > 1 ? `fill ${layers}x` : `res ${res}x`;
  stop?.();
  stage.replaceChildren();
  const el = document.createElement("canvas");
  stage.append(el);
  const dpr = Math.min(window.devicePixelRatio || 1, 3) * res;
  el.width = Math.round(stage.clientWidth * dpr);
  el.height = Math.round(stage.clientHeight * dpr);
  const failed = (e: unknown): Stats => ({
    variant: v,
    load,
    frame: Number.NaN,
    p95: Number.NaN,
    js: Number.NaN,
    gpu: undefined,
    draws: 0,
    error: e instanceof Error ? e.message : String(e),
  });
  let draw: Draw;
  try {
    draw = createRenderer(el, { smooth: false, depth: v !== "today" && v !== "flushes", backend: "webgl2" });
  } catch (e) {
    return Promise.resolve(failed(e));
  }
  const gl = draw.raw.kind === "webgl2" ? draw.raw.gl : undefined;
  // The browser may give a smaller drawing buffer than asked for: draw at what it gave.
  const bw = gl?.drawingBufferWidth ?? el.width;
  const bh = gl?.drawingBufferHeight ?? el.height;
  draw.resize(bw, bh);
  pixels = `${bw} x ${bh}`;
  const info = gl?.getExtension("WEBGL_debug_renderer_info");
  if (gl) gpuName = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
  const timer = gpuTimer(draw);
  const scene = makeScene(n);
  const scale = bw / stage.clientWidth;
  const w = bw / scale;
  const h = bh / scale;
  const frames: number[] = [];
  const js: number[] = [];
  const gpus: number[] = [];
  let draws = 0;
  let last = performance.now();
  const start = last;
  let raf = 0;
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      cancelAnimationFrame(raf);
      timer.dispose();
      draw.dispose();
      // Free the context now: browsers cap live WebGL contexts, and each run makes a new one.
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    };
    stop = () => {
      finish();
      resolve(failed("stopped"));
    };
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      try {
        const dt = Math.min(0.05, (now - last) / 1000);
        const t0 = performance.now();
        step(scene, dt);
        timer.begin();
        draw.begin("#10161c", w, h, scale);
        drawScene(draw, scene, v, w, h, layers);
        draws = draw.drawCalls;
        draw.end();
        timer.end();
        const spent = performance.now() - t0;
        if (seconds > 0 && now - start > 1000) {
          frames.push(now - last);
          js.push(spent);
          // Software GPUs (SwiftShader) report nonsense timings: keep only what a frame could take.
          if (timer.ms !== undefined && timer.ms < 1000) gpus.push(timer.ms);
          if (now - start > 1000 + seconds * 1000) {
            finish();
            resolve({
              variant: v,
              load,
              frame: median(frames),
              p95: p95(frames),
              js: median(js),
              gpu: gpus.length ? median(gpus) : undefined,
              draws,
            });
          }
        }
      } catch (e) {
        finish();
        resolve(failed(e));
      }
      last = now;
    };
    raf = requestAnimationFrame(frame);
  });
}

const results: Stats[] = [];
let resolution = 1;
let layers = 1;
const fmt = (x: number | undefined) => (x === undefined || Number.isNaN(x) ? "–" : x.toFixed(2));
const row = (r: Stats) => [r.variant, r.load, fmt(r.frame), fmt(r.p95), fmt(r.js), fmt(r.gpu), String(r.draws), r.error ?? ""];
const HEAD = ["variant", "load", "frame ms", "p95", "JS ms", "GPU ms", "draws", "error"];
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
function render(): void {
  table.innerHTML =
    `<tr>${HEAD.map((h) => `<th>${h}</th>`).join("")}</tr>` +
    results
      .map(
        (r) =>
          `<tr>${row(r)
            .map((c) => `<td>${esc(c)}</td>`)
            .join("")}</tr>`,
      )
      .join("");
  env.textContent = `${navigator.userAgent}\nGPU: ${gpuName}\nres load: ${resolution}x the screen's resolution, ${BOXES_AT} boxes; fill load: ${layers}x layers, ${FILL_BOXES} boxes; last buffer ${pixels}, DPR ${window.devicePixelRatio}`;
}

/** Raise the resolution until "today" misses the display's refresh by a third, or until 3x. */
async function calibrate(): Promise<number> {
  const idle = await show("today", 50, 1);
  if (idle.error) throw new Error(idle.error);
  for (const res of [1, 1.5, 2, 2.5, 3]) {
    status.textContent = `Finding a GPU load this device can't hold at full rate: ${res}x resolution…`;
    const r = await show("today", BOXES_AT, 1.5, res);
    if (r.error) throw new Error(r.error);
    if (r.frame > idle.frame * 1.33 || res === 3) return res;
  }
  return 3;
}

/** Raise the fill load until "today" misses the display's refresh by a third, or until 32 layers. */
async function calibrateFill(): Promise<number> {
  const idle = await show("today", 50, 1);
  if (idle.error) throw new Error(idle.error);
  for (const l of [2, 4, 8, 16, 32]) {
    status.textContent = `Finding a fill load this device can't hold at full rate: ${l} layers…`;
    const r = await show("today", FILL_BOXES, 1.5, 1, l);
    if (r.error) throw new Error(r.error);
    if (r.frame > idle.frame * 1.33 || l === 32) return l;
  }
  return 32;
}

/** Run `variants` twice, interleaved, keeping each one's faster run: thermal drift hits all of them alike. */
async function rounds(variants: Variant[], n: number, res: number, fill: number, label: string): Promise<void> {
  let i = 0;
  for (let round = 0; round < 2; round++)
    for (const v of variants) {
      i++;
      status.textContent = `${label}, run ${i} of ${2 * variants.length}: ${v}. Keep the screen on; wait for "Done".`;
      const r = await show(v, n, 4, res, fill);
      const prev = results.find((x) => x.variant === v && x.load === r.load);
      if (!prev) results.push(r);
      else if (!r.error && (prev.error || r.frame < prev.frame || (r.frame === prev.frame && r.js < prev.js)))
        results[results.indexOf(prev)] = r;
      render();
    }
}

let running = false;
async function runAll(): Promise<void> {
  if (running) return;
  running = true;
  results.length = 0;
  try {
    const forced = Number(params.get("res"));
    resolution = forced > 0 ? forced : await calibrate();
    await rounds(VARIANTS, BOXES_AT, resolution, 1, "Resolution load");
    const forcedFill = Number(params.get("layers"));
    layers = forcedFill > 1 ? forcedFill : await calibrateFill();
    await rounds(FILL_VARIANTS, FILL_BOXES, 1, layers, "Fill load");
    status.textContent = `Done. Copy the results and send them back. Lower is better; "today" is the baseline.`;
  } catch (e) {
    status.textContent = `Stopped: ${e instanceof Error ? e.message : String(e)}. Copy what's there and send it back.`;
    render();
  } finally {
    running = false;
  }
  void show(pick.value as Variant, 300);
}

pick.addEventListener("change", () => void show(pick.value as Variant, 300));
(document.getElementById("run") as HTMLButtonElement).addEventListener("click", () => void runAll());
(document.getElementById("copy") as HTMLButtonElement).addEventListener("click", async () => {
  const text = [HEAD.join("\t"), ...results.map((r) => row(r).join("\t")), status.textContent, env.textContent].join("\n");
  try {
    await navigator.clipboard.writeText(text);
    status.textContent = "Copied.";
  } catch {
    status.textContent = "Couldn't copy: select the table and copy it by hand.";
  }
});
void show("depth", 300);
