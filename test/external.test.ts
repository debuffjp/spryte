import { describe, expect, it } from "vitest";
import type { TextureSource } from "../src/backend.js";
import { Draw } from "../src/draw.js";
import { polygon } from "../src/shapes.js";
import { createSharedRenderer } from "../src/shared.js";
import { ExternalTexture, RenderTarget } from "../src/target.js";
import { WebGL2Backend } from "../src/webgl2.js";

/** A recording WebGL2 stand-in whose context-loss and scissor state the test controls. */
function hostGL() {
  const calls: { name: string; args: unknown[] }[] = [];
  const listeners = new Map<string, unknown>();
  const state = { lost: false, scissor: null as number[] | null, stencil: false };
  const target: Record<string | symbol, unknown> = {
    canvas: {
      addEventListener: (type: string, fn: unknown) => listeners.set(type, fn),
      removeEventListener: (type: string) => listeners.delete(type),
    },
    drawingBufferWidth: 100,
    drawingBufferHeight: 50,
    getShaderParameter: () => true,
    getProgramParameter: () => true,
    checkFramebufferStatus: () => "FRAMEBUFFER_COMPLETE",
    getParameter: (p: unknown) => (p === "MAX_TEXTURE_SIZE" ? 16384 : p === "SCISSOR_BOX" ? state.scissor : undefined),
    getUniformLocation: () => ({}),
    isContextLost: () => state.lost,
    isEnabled: (cap: unknown) => (cap === "SCISSOR_TEST" && state.scissor !== null) || (cap === "STENCIL_TEST" && state.stencil),
  };
  const gl = new Proxy(target, {
    get(t, key) {
      if (key in t) return t[key];
      if (typeof key !== "string") return undefined;
      if (/^[A-Z0-9_]+$/.test(key)) return key;
      return (...args: unknown[]) => {
        calls.push({ name: key, args });
        return key.startsWith("create") ? { kind: key.slice(6) } : undefined;
      };
    },
  });
  const named = (name: string) => calls.filter((c) => c.name === name);
  const since = (from: number, name: string) => calls.slice(from).filter((c) => c.name === name);
  return { gl: gl as unknown as WebGL2RenderingContext, calls, named, since, listeners, state };
}

const image = { width: 16, height: 16 } as unknown as TextureSource;
type Rec = ReturnType<typeof hostGL>;

/** Index of the first call named `name` at or after `from`. */
const first = (r: Rec, from: number, name: string) => r.calls.findIndex((c, i) => i >= from && c.name === name);
const last = (r: Rec, name: string) => r.calls.map((c) => c.name).lastIndexOf(name);

describe("draw.external", () => {
  it("submits queued sprites and shapes before run, and unbinds every sampler first", () => {
    const r = hostGL();
    const draw = new Draw(new WebGL2Backend(r.gl), false);
    draw.begin("#000", 100, 50, 1);
    draw.sprite(image, 0, 0);
    polygon(draw, [0, 0, 4, 0, 4, 4], "#fff");
    let at = -1;
    draw.external((raw) => {
      expect(raw.kind).toBe("webgl2");
      at = r.calls.length;
    });
    const before = r.calls.slice(0, at);
    expect(before.some((c) => c.name === "drawArraysInstanced")).toBe(true);
    expect(before.some((c) => c.name === "drawElements")).toBe(true);
    const unbound = before.filter((c) => c.name === "bindSampler" && c.args[1] === null).map((c) => c.args[0]);
    expect(unbound.slice(-8)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    draw.end();
  });

  it("restores program, vertex array, blend, fixed state and the canvas destination after run", () => {
    const r = hostGL();
    const draw = new Draw(new WebGL2Backend(r.gl), false);
    draw.begin("#000", 100, 50, 1);
    draw.blend("add");
    let at = 0;
    draw.clip(10, 5, 20, 10, () => {
      at = r.calls.length;
      draw.external(() => {});
    });
    const after = r.calls.slice(at);
    const names = after.map((c) => c.name);
    for (const n of ["useProgram", "bindVertexArray", "blendEquation", "colorMask", "activeTexture"]) expect(names).toContain(n);
    expect(after.find((c) => c.name === "blendFunc")?.args).toEqual(["ONE", "ONE"]);
    const disabled = after.filter((c) => c.name === "disable").map((c) => c.args[0]);
    for (const cap of ["DEPTH_TEST", "CULL_FACE", "STENCIL_TEST"]) expect(disabled).toContain(cap);
    expect(after.find((c) => c.name === "pixelStorei" && c.args[0] === "UNPACK_FLIP_Y_WEBGL")?.args[1]).toBe(false);
    expect(after.find((c) => c.name === "bindFramebuffer")?.args).toEqual(["FRAMEBUFFER", null]);
    expect(after.find((c) => c.name === "viewport")?.args).toEqual([0, 0, 100, 50]);
    // The clip, flipped against the canvas height: the first scissor after run, before the clip ends.
    expect(after.filter((c) => c.name === "scissor")[0]?.args).toEqual([10, 35, 20, 10]);
    // The sprite cache was forgotten: the next sprite looks its texture up again and draws.
    draw.sprite(image, 0, 0);
    draw.end();
    expect(r.since(at, "drawArraysInstanced")).toHaveLength(1);
  });

  it("goes back to the render target it was drawing into", () => {
    const r = hostGL();
    const draw = new Draw(new WebGL2Backend(r.gl), false);
    const target = draw.createTarget(32, 16);
    draw.begin("#000", 100, 50, 1);
    let fbo: unknown;
    draw.into(target, () => {
      fbo = r.calls[last(r, "bindFramebuffer")]?.args[1];
      const at = r.calls.length;
      draw.external(() => {});
      expect(r.calls[first(r, at, "bindFramebuffer")]?.args).toEqual(["FRAMEBUFFER", fbo]);
      expect(r.calls[first(r, at, "viewport")]?.args).toEqual([0, 0, 32, 16]);
    });
    expect(fbo).toBeTruthy();
    draw.end();
    expect(target).toBeInstanceOf(RenderTarget);
  });

  it("in shared mode, gives back the host's framebuffer, scissor and stencil", () => {
    const r = hostGL();
    r.state.scissor = [0, 0, 50, 50];
    r.state.stencil = true;
    const shared = createSharedRenderer(r.gl);
    const fb = { kind: "Framebuffer" } as unknown as WebGLFramebuffer;
    shared.target(fb, 100, 50);
    shared.draw.begin(null, 100, 50, 1);
    let at = 0;
    shared.draw.clip(40, 0, 20, 10, () => {
      at = r.calls.length;
      shared.draw.external(() => {});
    });
    const after = r.calls.slice(at);
    expect(after.find((c) => c.name === "bindFramebuffer")?.args).toEqual(["FRAMEBUFFER", fb]);
    expect(after.filter((c) => c.name === "enable").map((c) => c.args[0])).toContain("STENCIL_TEST");
    // spryte's clip intersected with the host's scissor box, then the host's own back when the clip ends.
    expect(after.filter((c) => c.name === "scissor").at(-2)?.args).toEqual([40, 40, 10, 10]);
    shared.draw.end();
  });

  it("skips run while the context is lost", () => {
    const r = hostGL();
    const shared = createSharedRenderer(r.gl);
    r.state.lost = true;
    shared.draw.begin(null, 100, 50, 1);
    let ran = false;
    shared.draw.external(() => {
      ran = true;
    });
    shared.draw.end();
    expect(ran).toBe(false);
  });
});

describe("draw.lend", () => {
  it("draws the lent texture with v flipped under flipY, and invalidate forgets it without deleting it", () => {
    const r = hostGL();
    const draw = new Draw(new WebGL2Backend(r.gl), false);
    const tex = { kind: "Theirs" } as unknown as WebGLTexture;
    const view = new ExternalTexture();
    draw.lend(view, tex, 64, 32, { flipY: true });
    expect([view.width, view.height]).toEqual([64, 32]);
    draw.begin("#000", 100, 50, 1);
    draw.sprite({ image: view, x: 0, y: 0, w: 64, h: 32 }, 0, 0);
    draw.end();
    expect(r.named("bindTexture").some((c) => c.args[1] === tex)).toBe(true);
    const info = r.named("uniform3fv").at(-1)?.args[1] as Float32Array;
    expect([info[0], info[1], info[2]]).toEqual([1 / 64, Math.fround(-1 / 32), 1]);
    expect(r.named("texImage2D").filter((c) => c.args.includes(view))).toHaveLength(0);
    draw.invalidate(view);
    expect(r.named("deleteTexture").some((c) => c.args[0] === tex)).toBe(false);
    draw.begin("#000", 100, 50, 1);
    expect(() => draw.sprite(view, 0, 0)).toThrow(/draw.lend/);
  });

  it("keeps a lent texture across shared frames, where borrowed ones are asked for again", () => {
    const r = hostGL();
    const shared = createSharedRenderer(r.gl);
    const tex = { kind: "Theirs" } as unknown as WebGLTexture;
    const view = new ExternalTexture();
    shared.draw.lend(view, tex, 8, 8);
    for (let i = 0; i < 2; i++) {
      shared.draw.begin(null, 100, 50, 1);
      shared.draw.sprite(view, 0, 0);
      shared.draw.end();
    }
    expect(r.named("bindTexture").filter((c) => c.args[1] === tex).length).toBeGreaterThanOrEqual(2);
  });
});
