// What a batch break costs. The same layered scene with 0 or 200 breaks a frame (blend switches around glow
// sprites), at the screen's resolution and at 3x. When each batch rewrote the start of one instance buffer, a
// Mali-G715 phone took 253 ms a frame for 200 breaks at either resolution: every rewrite waited for the frame's
// earlier batches. With fresh storage per batch the same phone holds its 16.8 ms refresh.
import { createRenderer, type Draw } from "spryte";

interface Case {
  breaks: number;
  res: number;
}
const CASES: Case[] = [
  { breaks: 0, res: 1 },
  { breaks: 200, res: 1 },
  { breaks: 0, res: 3 },
  { breaks: 200, res: 3 },
];
const label = (c: Case) => `${c.breaks} breaks ${c.res}x`;

// ---- art and scene -------------------------------------------------------------------------------------

function tile(fill: string, edge: string): OffscreenCanvas {
  const c = new OffscreenCanvas(32, 32);
  const g = c.getContext("2d") as OffscreenCanvasRenderingContext2D;
  g.fillStyle = edge;
  g.fillRect(0, 0, 32, 32);
  g.fillStyle = fill;
  g.fillRect(2, 2, 28, 28);
  return c;
}
const TILES = [tile("#3d5a46", "#2c4233"), tile("#8f897d", "#6e695f"), tile("#c9c3b6", "#a39d90")];
const GLOW = (() => {
  const c = new OffscreenCanvas(16, 16);
  const g = c.getContext("2d") as OffscreenCanvasRenderingContext2D;
  const grad = g.createRadialGradient(8, 8, 0, 8, 8, 8);
  grad.addColorStop(0, "#ffd36bff");
  grad.addColorStop(1, "#ffd36b00");
  g.fillStyle = grad;
  g.fillRect(0, 0, 16, 16);
  return c;
})();
const o = { origin: [0, 0] as [number, number], alpha: 0.85 };

/** Three layers of 32-unit tiles over the view (overdraw 3), then `breaks` glows, each in its own add-blend batch. */
function drawScene(draw: Draw, w: number, h: number, t: number, breaks: number): void {
  for (let layer = 0; layer < 3; layer++) {
    const dx = (t * (10 + layer * 7)) % 32;
    const img = TILES[layer] as OffscreenCanvas;
    o.alpha = layer === 0 ? 1 : 0.85;
    for (let y = -32; y < h; y += 32) for (let x = -32; x < w; x += 32) draw.sprite(img, x + dx, y, o);
  }
  for (let i = 0; i < breaks; i++) {
    const x = ((i * 97.3 + t * 40) % (w + 32)) - 16;
    const y = ((i * 53.9) % (h + 32)) - 16;
    draw.blend("add");
    draw.sprite(GLOW, x, y);
    draw.blend("normal");
    // A normal sprite after each glow, so every switch really ends a batch with something in it.
    draw.sprite(TILES[2] as OffscreenCanvas, x + 8, y + 8, o);
  }
}

// ---- running and timing --------------------------------------------------------------------------------

const stage = document.getElementById("stage") as HTMLDivElement;
const status = document.getElementById("status") as HTMLDivElement;
const table = document.getElementById("results") as HTMLTableElement;
const env = document.getElementById("env") as HTMLPreElement;

interface Stats {
  name: string;
  frame: number;
  p95: number;
  js: number;
  draws: number;
  buffer: string;
  error?: string;
}
const median = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] ?? Number.NaN;
const p95 = (a: number[]) => [...a].sort((x, y) => x - y)[Math.floor(a.length * 0.95)] ?? Number.NaN;
let gpuName = "";

/** Run case `c` for `seconds` after a one-second warm-up. A failure resolves with its message. */
function run(c: Case, seconds: number): Promise<Stats> {
  stage.replaceChildren();
  const el = document.createElement("canvas");
  stage.append(el);
  const dpr = Math.min(window.devicePixelRatio || 1, 3) * c.res;
  el.width = Math.round(stage.clientWidth * dpr);
  el.height = Math.round(stage.clientHeight * dpr);
  const failed = (e: unknown): Stats => ({
    name: label(c),
    frame: Number.NaN,
    p95: Number.NaN,
    js: Number.NaN,
    draws: 0,
    buffer: "",
    error: e instanceof Error ? e.message : String(e),
  });
  let draw: Draw;
  try {
    draw = createRenderer(el, { smooth: false, backend: "webgl2" });
  } catch (e) {
    return Promise.resolve(failed(e));
  }
  const gl = draw.raw.kind === "webgl2" ? draw.raw.gl : undefined;
  const bw = gl?.drawingBufferWidth ?? el.width;
  const bh = gl?.drawingBufferHeight ?? el.height;
  draw.resize(bw, bh);
  const info = gl?.getExtension("WEBGL_debug_renderer_info");
  if (gl) gpuName = info ? String(gl.getParameter(info.UNMASKED_RENDERER_WEBGL)) : String(gl.getParameter(gl.RENDERER));
  const scale = bw / stage.clientWidth;
  const w = bw / scale;
  const h = bh / scale;
  const frames: number[] = [];
  const js: number[] = [];
  let draws = 0;
  let last = performance.now();
  const start = last;
  let raf = 0;
  return new Promise((resolve) => {
    const finish = () => {
      cancelAnimationFrame(raf);
      draw.dispose();
      gl?.getExtension("WEBGL_lose_context")?.loseContext();
    };
    const frame = (now: number) => {
      raf = requestAnimationFrame(frame);
      try {
        const t0 = performance.now();
        draw.begin("#10161c", w, h, scale);
        drawScene(draw, w, h, (now - start) / 1000, c.breaks);
        draws = draw.drawCalls;
        draw.end();
        const spent = performance.now() - t0;
        if (now - start > 1000) {
          frames.push(now - last);
          js.push(spent);
          if (now - start > 1000 + seconds * 1000) {
            finish();
            resolve({ name: label(c), frame: median(frames), p95: p95(frames), js: median(js), draws, buffer: `${bw} x ${bh}` });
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
const fmt = (x: number) => (Number.isNaN(x) ? "–" : x.toFixed(2));
const row = (r: Stats) => [r.name, fmt(r.frame), fmt(r.p95), fmt(r.js), String(r.draws), r.buffer, r.error ?? ""];
const esc = (s: string) => s.replace(/[&<>"']/g, (ch) => `&#${ch.charCodeAt(0)};`);
const HEAD = ["case", "frame ms", "p95", "JS ms", "draws", "buffer", "error"];
function render(): void {
  table.innerHTML = `<tr>${HEAD.map((h) => `<th>${h}</th>`).join("")}</tr>${results
    .map(
      (r) =>
        `<tr>${row(r)
          .map((c) => `<td>${esc(c)}</td>`)
          .join("")}</tr>`,
    )
    .join("")}`;
  env.textContent = `${navigator.userAgent}\nGPU: ${gpuName}\nDPR ${window.devicePixelRatio}`;
}

let running = false;
async function runAll(): Promise<void> {
  if (running) return;
  running = true;
  results.length = 0;
  // Two rounds, interleaved, keeping each case's faster run: thermal drift hits all of them alike.
  let i = 0;
  for (let round = 0; round < 2; round++)
    for (const c of CASES) {
      i++;
      status.textContent = `Run ${i} of ${2 * CASES.length}: ${label(c)}. Keep the screen on; wait for "Done".`;
      const r = await run(c, 4);
      const prev = results.find((x) => x.name === r.name);
      if (!prev) results.push(r);
      else if (!r.error && (prev.error || r.frame < prev.frame)) results[results.indexOf(prev)] = r;
      render();
    }
  status.textContent = `Done. Copy the results and send them back. Compare each "200 breaks" row with "0 breaks" at the same resolution.`;
  running = false;
}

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
