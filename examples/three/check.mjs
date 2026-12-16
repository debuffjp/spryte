// Real-GPU check of three.js drawing on spryte's context mid-frame: node examples/three/check.mjs
// Needs `npm install` in this folder (three). `spryte` resolves to ../../src, so it checks the source in this
// checkout. The example's TypeScript is checked against three's types first.
import { execFileSync } from "node:child_process";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { chromium, firefox, webkit } from "playwright-core";
import { createServer } from "vite";

const root = dirname(fileURLToPath(import.meta.url));
const spryte = join(root, "..", "..");
const W = 320;
const H = 180;

const tsc = join(dirname(createRequire(import.meta.url).resolve("typescript/package.json")), "bin", "tsc");
execFileSync(process.execPath, [tsc, "--noEmit", "-p", root], { stdio: "inherit" });

const server = await createServer({
  root,
  logLevel: "error",
  server: { port: 0, fs: { allow: [spryte] } },
  resolve: { alias: { spryte: join(spryte, "src", "index.ts") } },
});
await server.listen();
const engine = process.env.SPRYTE_BROWSER;
const browser =
  engine === "firefox" || engine === "webkit"
    ? await { firefox, webkit }[engine].launch()
    : await chromium.launch({ channel: process.env.SPRYTE_BROWSER_CHANNEL ?? "chrome", args: ["--ignore-gpu-blocklist"] });
let failed = false;
try {
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message.split("\n")[0]));
  await page.goto(`${server.resolvedUrls.local[0]}?check`);
  await page.waitForFunction(() => window.__check?.pixels && window.__check.frames >= 20, undefined, { timeout: 30_000 });
  const [arr, glErrors] = await page.evaluate(() => [Array.from(window.__check.pixels), window.__check.errors.slice(0, 3)]);
  const px = Uint8Array.from(arr);
  // readPixels rows run bottom up; (x, y) here is from the top left.
  const at = (x, y) => Array.from(px.subarray(((H - 1 - y) * W + x) * 4, ((H - 1 - y) * W + x) * 4 + 3));
  const cube = at(W / 2 - 20, H / 2);
  const bar = at(W / 2, H / 2);
  const sky = at(4, 15);
  const results = [
    ["no page or GL errors", errors.length + glErrors.length === 0, [...errors, ...glErrors].join(" | ") || "none"],
    ["the sky spryte drew first shows around the cube", sky.join() === "32,64,96", sky.join()],
    ["three.js's orange cube is drawn in the middle", cube[0] > 100 && cube[0] > cube[2] + 60, cube.join()],
    ["spryte's bar drawn after the cube covers it", bar.join() === "255,64,96", bar.join()],
  ];
  for (const [name, ok, detail] of results) {
    if (!ok) failed = true;
    console.log(`${ok ? "pass" : "FAIL"}  ${name} (${detail})`);
  }
} finally {
  await browser.close();
  await server.close();
}
process.exit(failed ? 1 : 0);
