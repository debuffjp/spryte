// three.js on spryte's WebGL2 context, in the middle of a spryte frame, with no copy: three.js renders a cube into a
// render target inside draw.external, and spryte draws that target's texture as a sprite through draw.lend.
import { createRenderer, ExternalTexture } from "spryte";
import * as THREE from "three";

const W = 320;
const H = 180;
const SIZE = 128;
const canvas = document.getElementById("c") as HTMLCanvasElement;
const draw = createRenderer(canvas, { backend: "webgl2", smooth: false });
await draw.ready;
draw.resize(W, H);
const raw = draw.raw;
if (raw.kind !== "webgl2") throw new Error("this example needs WebGL2");

// Colours as authored: three.js would otherwise write linear light into the render target, which spryte draws as
// sRGB bytes, too dark.
THREE.ColorManagement.enabled = false;
const three = new THREE.WebGLRenderer({ canvas, context: raw.gl });
three.outputColorSpace = THREE.LinearSRGBColorSpace;
three.autoClear = false;
const target = new THREE.WebGLRenderTarget(SIZE, SIZE, { magFilter: THREE.NearestFilter, minFilter: THREE.NearestFilter });
const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(40, 1, 0.1, 10);
camera.position.set(0, 0, 4);
const cube = new THREE.Mesh(new THREE.BoxGeometry(1.4, 1.4, 1.4), new THREE.MeshLambertMaterial({ color: 0xffb030 }));
scene.add(cube, new THREE.AmbientLight(0xffffff, 2));
const sun = new THREE.DirectionalLight(0xffffff, 3);
sun.position.set(2, 3, 4);
scene.add(sun);
const view = new ExternalTexture();

const check = { frames: 0, errors: [] as string[], pixels: null as Uint8Array | null };
(window as unknown as { __check: typeof check }).__check = check;

// ?check (the browser check) holds the cube still, so its pixels are the same every run.
const still = new URLSearchParams(location.search).has("check");

function frame(t: number) {
  cube.rotation.set(still ? 0.5 : t / 1300, still ? 0.7 : t / 900, 0);
  draw.begin("#204060", W, H, 1);
  for (let y = 0; y < H; y += 20) draw.rect(0, y, W, 10, "#2a5078"); // drawn before the cube
  draw.external(() => {
    three.resetState(); // spryte changed GL state since three.js last looked
    three.setRenderTarget(target);
    three.setClearColor(0x000000, 0);
    three.clear();
    three.render(scene, camera);
    three.setRenderTarget(null);
  });
  // Lend every frame: after a context loss and restore, three.js makes a new texture for the target.
  const texture = (three.properties.get(target.texture) as { __webglTexture?: WebGLTexture }).__webglTexture;
  if (texture) {
    draw.lend(view, texture, SIZE, SIZE, { flipY: true });
    draw.sprite(view, W / 2, H / 2);
  }
  draw.rect(W / 2 - 4, 0, 8, H, "#ff4060"); // drawn after the cube, so over it
  draw.end();
  check.frames++;
  const error = raw.kind === "webgl2" ? raw.gl.getError() : 0;
  if (error) check.errors.push(`GL error 0x${error.toString(16)}`);
  if (check.frames === 10 && raw.kind === "webgl2") {
    // Read before the browser presents the frame.
    const px = new Uint8Array(W * H * 4);
    raw.gl.readPixels(0, 0, W, H, raw.gl.RGBA, raw.gl.UNSIGNED_BYTE, px);
    check.pixels = px;
  }
  requestAnimationFrame(frame);
}
requestAnimationFrame(frame);
