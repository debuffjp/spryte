# spryte API

Agents writing a scene can start from the one-page [agent cheat sheet](https://github.com/debuffjp/debuff/blob/main/packages/spryte/docs/agent-cheatsheet.md).

Everything is exported from `spryte`. Units are **logical**: you choose them in `begin()`, and spryte maps them onto the canvas's backing pixels.

## createRenderer(canvas, options?) → Draw

| Option | Default | |
| --- | --- | --- |
| `backend` | `"auto"` | `"auto"`: WebGL2, falling back to Canvas 2D. `"webgl2"`: throws if WebGL2 is unavailable. `"2d"`: always Canvas 2D. |
| `smooth` | `true` | Default image filtering. Use `false` for pixel art. Can be overridden per sprite. |
| `mipmaps` | `false` | Build mip levels for each image on upload, so smooth images drawn well below their size (zoomed-out maps, charts, thumbnails) stay steady instead of shimmering. Costs a third more GPU memory per image. Pad sprite-sheet frames by a few pixels, or neighbours bleed in at small sizes. WebGL2 only; `smooth: false` draws and render targets are unaffected. Added in 0.12.0. |
| `transparent` | `false` | See-through canvas: clear with an alpha colour (`"#0000"`) to draw over the page or another canvas, such as particles over a PixiJS scene. Opaque is slightly cheaper for the compositor. |
| `depth` | `false` | Give the canvas a depth buffer, for `depth()` blocks (see [Depth](#depth-018)) or depth tests you set up yourself through `draw.raw`. Outside `depth()` spryte draws in call order and never reads it. Added in 0.18.0; before that every canvas got WebGL's default depth buffer (usually 24 bits, about 4 bytes per pixel) whether or not anything used it. Under `blendSpace: "linear"` the sRGB framebuffer gets the depth buffer instead of the canvas, made on the first `depth()` call. WebGL2 only. |
| `blendSpace` | `"srgb"` | Where ink meets paper. `"srgb"` mixes sRGB bytes, as CSS and Canvas 2D do, so anti-aliased edges come out dark: dark-on-light text and shapes look heavier, light-on-dark ones thinner. `"linear"` (since 0.13) mixes in linear light, so swapping the colours keeps the weight and glows add up like light. It draws into an sRGB framebuffer and copies it to the canvas at `end()`, one extra full-screen pass (0.05 to 0.13 ms per full-HD frame on a desktop GPU). Colour images and render targets are stored as sRGB; mark data images (MSDF atlases, lookup tables) with `asData(image)` before their first draw (a library can set `image[Symbol.for("spryte.data")] = true` instead, since 0.14.0), and make data render targets with `createTarget(w, h, { data: true })`. Custom shaders receive linear colours and turn their own colour uniforms into linear light with `spryte_toLinear(rgb)`, which is a no-op under `"srgb"`; `SPRYTE_LINEAR` is defined in linear mode. WebGL2 only: Canvas 2D and shared renderers mix sRGB. |

The Canvas 2D backend is a separate chunk, loaded only on fallback. Until it arrives (a few milliseconds), frames draw nothing.

## Frame lifecycle

```ts
draw.resize(canvas.width, canvas.height); // after you change the canvas's backing size
draw.begin(clear, width, height, scale);  // clear colour, logical size, backing pixels per logical unit
// ...draw calls, in paint order...
draw.end();                               // submits the frame
draw.dispose();                           // frees GPU objects and listeners; the Draw is unusable after
```

`scale` is usually `canvas.width / width` (CSS scale times `devicePixelRatio`). It also sets the resolution that text is rasterised at. A `clear` of `null` draws over what's already there: an overlay, a second pass, or a frame another engine began.

## Drawing

| Method | |
| --- | --- |
| `rect(x, y, w, h, color)` | Filled rectangle. |
| `circle(x, y, r, color)` | Filled, antialiased circle. |
| `line(x1, y1, x2, y2, width, color)` | Drawn as a rotated rectangle. |
| `sprite(frameOrImage, x, y, options?)` | Image or `Frame` (`{ image, x, y, w, h }`), anchored at `origin` (default centre). Options: `origin`, `scaleX`, `scaleY`, `rotation` (radians), `flipX`, `flipY`, `alpha`, `tint`, `flash` (0-1 toward white), `smooth`, and from 0.16 `user` and `user2` (floats a custom shader reads as `user()` and `user2()`, see below). **Doesn't allocate:** reuse one options object in hot loops. A game with many call sites that pass different options should build each object with `spriteOptions()` (0.13+, below). |
| `sprites(frame, positions, count?, options?, each?)` | One frame at many positions: particles, bullets, swarms. `positions` is x, y pairs. On WebGL2, a reused `Float32Array` is uploaded to the GPU as is, with **no JavaScript work per copy**. Other array types are copied into a staging array first, and on the Canvas 2D fallback each copy is drawn as its own quad. Inside `withShader` it stays instanced (before 0.8 it drew one quad per copy there). `options` apply to every copy. `each` adds per-copy values: `scale` (Float32Array), `rotation` (Float32Array, radians) `color` (Uint32Array of `0xRRGGBBAA`, multiplied with the tint), `frame` (an index per copy into the `Frame[]` passed as the first argument, for a belt of different items or an animation at different phases) and, from 0.13, `user` (one float per copy that a custom shader reads as `user()`, see below) and, from 0.18, `depth` (one float per copy inside a `depth()` block, see [Depth](#depth-018)). Per-copy values combine with `options`: scale multiplies `scaleX`/`scaleY` (flips still apply), rotation adds to `rotation`, colour multiplies the tint per channel, and alpha is `options.alpha` × tint alpha × colour alpha × `draw.alpha`. Scale, rotation and colour are uploaded as is; `frame` is expanded into a uv and size per copy. For interleaved data, see below. Frames on one image stay one draw call; frames across images fall back to one quad per copy, and since 0.12.3 spryte warns about that once in development (`import.meta.env.DEV`). `count` is clamped to the shortest array, and a `NaN` or negative count draws nothing. The output is pixel-identical to a `sprite()` loop with the same values, including pixel snapping (checked on a real GPU by `npm run test:browser`). It's one draw call on WebGL2 and breaks the current batch. |
| `text(text, x, y, options?)` | `font` (CSS string or `BitmapFont`), `color`, `align`, `baseline`, `alpha`. CSS text is rasterised once and cached (LRU, 256 entries). |
| `measure(text, font?)` | Logical `{ w, h }` that `text()` fills. |

Bitmap text snaps each glyph's final position to whole logical pixels after alignment, scale and translation,
on both backends. Rotated or skewed glyphs keep their transformed positions. Before 0.12.2, only local positions
were rounded: fractional parent translations could leave centred or right-aligned text between pixels. For
those versions, round the final translation before calling `scale()` when laying out pixel text with `measure()`.

**Interleaved data** (0.8+): set `each.stride` and `positions` becomes one record of `stride` floats per copy, uploaded as is. The `each` fields then take offsets into the record instead of arrays; `each.position` is the offset of x (default 0). `positions` must be a `Float32Array`, and it may view a `SharedArrayBuffer` that a worker writes. Colour at an offset is read as the record's bits there, so write it through a `Uint32Array` on the same buffer:

```ts
// [x, y, scale, colour] per copy
const data = new Float32Array(MAX * 4);
const bits = new Uint32Array(data.buffer);
draw.sprites(dot, data, n, {}, { stride: 4, scale: 2, color: 3 });
```

`sprites` reads its arrays during the call and doesn't keep them. A view of wasm memory detaches when that memory grows (unless the memory is shared), and a detached array has length 0, so nothing draws. Recreate the view after growth, or each frame. From 0.12.1 spryte warns once per renderer in browsers that report `ArrayBuffer.prototype.detached`; before, it drew nothing with no message.

`count` is clamped to whole records, and an offset without `stride` throws.

**Per-copy shader values** (0.13+): `each.user` gives every copy one float, which a custom shader reads as `user()`: a copy's place in a row for a staggered effect, a particle's age, a tile variant. It takes a `Float32Array` (or any number array), or an offset into the record with `stride`. From 0.16, `draw.sprite(frame, x, y, { user, user2 })` sets the same two values for one sprite, and the sprite stays in the batch: a per-sprite share, variant or flag no longer has to ride in the tint. Everything else (`text()`, shapes, a sprite that sets neither) reads 0. Before 0.16, `user()` was 0 for everything that wasn't a `draw.sprites` copy, `sprite()` included. Without a custom shader the values do nothing. The Canvas 2D fallback ignores it, as it ignores shaders. A float holds whole numbers exactly up to 16,777,216. Its cost on the instanced path hasn't been measured yet.

A row of tiles in one `draw.sprites` call, each fading in a little after the one before it:

```ts
const MAX = 64;
const pos = new Float32Array(MAX * 2);
const place = new Float32Array(MAX);

const stagger = draw.createShader(`
  uniform float time;
  vec4 effect(vec4 color, highp vec2 uv) {
    float t = clamp((time - user() * 0.05) * 4.0, 0.0, 1.0); // each copy starts 50 ms after the last
    return source(uv) * color * t;
  }
`);

function drawRow(n: number, x: number, y: number, seconds: number) {
  for (let i = 0; i < n; i++) {
    pos[i * 2] = x + i * 8; // 8 pixel advance
    pos[i * 2 + 1] = y;
    place[i] = i;           // the copy's place in the row, read as user()
  }
  stagger.set("time", seconds);
  draw.withShader(stagger, () => draw.sprites(tile, pos, n, {}, { user: place }));
}
```

Hashing `user()` with `time` in the shader gives each copy its own flicker or tint. The shader can't change which frame a copy draws: use `each.frame` for that.

**Colours** are CSS hex strings (`#rgb`, `#rgba`, `#rrggbb`, `#rrggbbaa`), numbers `0xRRGGBBAA`, or any CSS colour (resolved once through a canvas, then cached).

## State

| | |
| --- | --- |
| `push()`, `pop()`, `translate(x, y)`, `scale(x, y?)`, `rotate(rad)` | Transform stack. `begin()` resets it. |
| `transform(a, b, c, d, e, f)` | Multiply a matrix (Canvas order: x' = a·x + c·y + e, y' = b·x + d·y + f) onto the transform: a camera or parent transform from another engine, skew included. |
| `clip(x, y, w, h, fn)` | Draws inside `fn` are clipped to the rectangle's screen bounds. Nested clips intersect. |
| `withCamera(camera, fn)` | Applies `camera.view()` (any `{ view(): Matrix }`) for the draws inside `fn`. |
| `blend(mode)` | `"normal"`, `"add"` (glow), `"multiply"` (shadows, tinted light), `"screen"` (soft lightening) or `"erase"` (cut alpha out, e.g. holes in a render target). Pixel-identical on WebGL2 and Canvas 2D over opaque pixels. Erase in render targets or on a `transparent` canvas: what an erased opaque canvas shows is up to the browser. |
| `alpha` | Global alpha multiplier. |
| `smooth` | Default filtering. |
| `font` | Default font: a CSS string, a `BitmapFont`, or a function returning one (evaluated lazily). |
| `invalidate(image)` | Re-upload an image whose pixels changed. For an `ExternalTexture`, forget its lent texture. |

### Optional features

Imported functions that take the `Draw`, so an app only ships the ones it uses (startup stays at spryte's core size otherwise):

```ts
import { blur, filter, mask, mesh, nineSlice, roundRect } from "spryte";
roundRect(draw, 8, 8, 120, 40, 6, "#222c");
```

| Function | Notes |
| --- | --- |
| `spriteOptions(o?)` | Sprite options with every field present (`undefined` for a default), in one order (0.13+). V8 caches `sprite()`'s property reads for up to four object shapes, and a game passing `{ rotation }` in one place, `{ tint }` in another and `{}` elsewhere goes past that: with eight shapes, `sprite()` ran about twice as slow as with the same eight built by `spriteOptions` (200k calls, Node 22). Build them once and change fields in place. With only one or two shapes it costs a little, so skip it there. |
| `polygon(draw, points, color, count?)` | Filled, antialiased polygon through `[x0, y0, x1, y1, …]`. Concave is fine; it shouldn't cross itself. |
| `polyline(draw, points, width, color, closed?, count?)` | Antialiased line through the points, mitred joins, flat ends. Lines under a pixel fade rather than vanish. |
| `lines(draw, segments, count?, options?, each?)` | Many lines in one call (0.15+): graph edges, grids, vector fields. `segments` is x1, y1, x2, y2 per line. On WebGL2 it's one draw call and a `Float32Array` is uploaded as is, with **no JavaScript work per line**; the GPU turns each line into a quad. Options: `width` (default 1), `color` (default white), `alpha`. `each` adds `width` (per-line array, multiplied with `options.width`) and `color` (Uint32Array of `0xRRGGBBAA`, multiplied with `options.color` per channel). Alpha is `options.alpha` × colour alpha × `draw.alpha`. Each line lands on the pixels `line()` would draw with the same values (checked on a real GPU by `npm run test:browser`; a GPU whose float maths differs may flip a few edge pixels). `count` is clamped to the shortest array; a `NaN` or negative count draws nothing; zero-length lines draw nothing. Custom shaders (`withShader`) don't apply on WebGL2. On the Canvas 2D fallback each line is drawn with `draw.line()`. Import it like the other shape functions, so apps that don't draw lines don't include it. Breaks the current batch. |
| `roundRect(draw, x, y, w, h, radius, color, lineWidth?)` | Rounded rectangle, filled or (with `lineWidth`) outlined. |
| `ring(draw, x, y, radius, width, color)` | Circle outline. |
| `mesh(draw, frame, vertices, uvs, indices?, options?)` | An image stretched over triangles (0.12+): trails, ropes, flags, bent sprites. `vertices` are `x, y` pairs in the current transform's units, `uvs` matching pairs in source pixels from the frame's top-left, `indices` three vertex numbers per triangle (default: every three vertices). Joins the shape batch on WebGL2; custom shaders don't apply. Canvas 2D draws each triangle clipped, with faint lines possible along shared edges. Options: `tint`, `alpha`, `flash`, `smooth`. |
| `nineSlice(draw, frame, x, y, w, h, insets, options?)` | UI panel: corners keep their size (`insets` in source pixels, one number or `[l, t, r, b]`), edges and centre stretch. Nine quads. Options: `tint`, `alpha`, `flash`, `smooth`. |
| `tiled(draw, frame, x, y, w, h, options?)` | Fill a box with a repeating frame (works inside atlases). Options add `offsetX`, `offsetY` (scroll, wraps) and `scale`. One quad per visible tile. |
| `mask(draw, shape, fn)` | Keep what `fn` draws only where `shape` draws (soft edges use the shape's alpha). Same units, transform and clips as outside; nests; works inside `into()`. Two offscreen passes at the destination's size, so mask groups, not single sprites. |
| `depth(draw, mode, options, fn)` | Draw `fn` against a depth buffer, so what's nearer hides what's behind it whatever the call order (0.18+). See [Depth](#depth-018). |
| `filter(draw, filters, fn)` | Draw `fn` through filters in order: `blur(radius)`, `grayscale()`, `sepia()`, `saturate()`, `hueRotate()`, `brightness()`, `contrast()`, `invert()` (all on both backends, matching CSS filters) and `colorMatrix(m)` (WebGL2 only). Glow: blur an additive copy, then draw the sharp one. On the Canvas 2D fallback, filters use `ctx.filter`: browsers that ignore it (Safari before 18) draw unfiltered, with a warning. |

## Static layers (0.11+)

For sprites that don't change from frame to frame, such as a tilemap, a background or a level's scenery: record them once, then replay them each frame under the camera. On WebGL2 a replay is one draw call per eight images the layer uses, with no JavaScript work per sprite.

```ts
const ground = draw.record((d) => {
  for (const t of map.tiles) d.sprite(tileFrames[t.id], t.x * 16, t.y * 16, { origin: [0, 0] });
});

// each frame:
draw.withCamera(camera, () => draw.replay(ground));

// when the map changes, or you're done with it:
ground.dispose();
```

- Inside `record()`, `draw.sprite` with any options is recorded (plus `push`, `translate`, `pop` and other transforms), in the layer's own coordinates. Nothing is drawn. Other drawing calls throw.
- `replay()` draws under the current transform, clip and blend mode, and puts the same pixels on screen as drawing the sprites one by one there, pixel snapping included at fractional camera offsets and zoom. That's checked on a real GPU by `npm run test:browser` on both backends.
- `draw.alpha` applies at replay, not when recording. Under `draw.alpha` below 1, a custom shader (`withShader`), a recording made under scale or rotation, or the Canvas 2D backend, `replay()` draws the sprites one by one instead: the same pixels, without the saving.
- A layer holds the images it was recorded with. To change a tile, record the layer again. Animated tiles aren't covered yet: draw them on top with `sprite()`.
- After a WebGL context loss, the layer's GPU buffers are rebuilt on the next replay. `layer.dispose()` frees them; replaying afterwards builds them again.
- A render target can do the same job (draw the layer into a target once, then draw the target), but it costs width × height × 4 bytes, can't be larger than `MAX_TEXTURE_SIZE`, and resamples under zoom. A layer has none of those limits.

## Depth (0.18+)

For scenes where call order can't say what's in front: isometric cities, rooms with furniture, a person walking behind one wall and in front of another. Give each sprite a depth, larger nearer, and the GPU's depth buffer hides what's behind, whatever order you draw in. The design is ADR 0020 (`docs/adr/0020-spryte-depth.md` in the debuff repo).

```ts
import { createRenderer, depth } from "spryte";
const draw = createRenderer(canvas, { smooth: false, depth: true }); // depth: true gives the canvas a depth buffer

draw.begin("#000", w, h, dpr);                       // clears depth with the colour
depth(draw, "opaque", { range: [0, 64] }, () => draw.replay(ground));
depth(draw, "cutout", { range: [0, 64] }, () => {
  for (const t of things) draw.sprite(t.image, t.x, t.y, { depth: t.wx + t.wy }); // any order
});
depth(draw, "blend", { range: [0, 64] }, () => draw.sprite(glass, gx, gy, { depth: gd, alpha: 0.4 }));
draw.end();
```

| Mode | Depth test | Depth write | Blending | Pixels below alpha 0.5 | For |
| --- | --- | --- | --- | --- | --- |
| `"opaque"` | yes | yes | off | drawn | ground, walls, solid tiles |
| `"cutout"` | yes | yes | off | dropped; the rest draw at full alpha | pixel art, people, props, foliage |
| `"blend"` | yes | no | on | blended | glass, smoke, soft edges, particles |

- spryte never reorders draws. Draw opaque, then cutout, then blend. At equal depth the later call wins, as in painter's order. Blended sprites don't hide each other, so draw them back to front yourself, usually with the coarse sort you have anyway.
- `range: [far, near]` (default `[0, 1]`) is in your own units, such as world `x + y`. Depths outside it clamp to its ends. A change of range or `at` ends the batch.
- `{ depth }` on `sprite()`, `options.depth` and `each.depth` (per copy, or an offset with `stride`) on `sprites()`. A layer from `record()` keeps the depths its sprites were recorded with, and `replay()` inside a block draws it in one call per eight images as usual.
- What has no depth of its own (shapes, `rect`, `line`, `circle`, `text`, `mesh`, sprites without the option) sits at the block's `at`, which defaults to the far end. For a label in front of a unit, nest a block with `at` set to the unit's depth.
- Blending is off in `"opaque"` and `"cutout"`, so `draw.blend()` modes apply only in `"blend"`. Soft-edged art in `"opaque"` gets dark fringes and in `"cutout"` hard edges: draw it in `"blend"`.
- A custom shader can give each pixel its own depth by defining `highp float depth(highp float d, highp vec2 uv)` beside `effect()`: `d` is the sprite's depth, and it returns this pixel's in range units. `frameUv()`, `user()` and `user2()` are there for boxes and slopes. Only shaders that define it write per-pixel depth, which turns off early depth tests on most phone GPUs for that draw; the rest keep them.
- Inside `draw.into(target, …)`, the target needs its own depth buffer: `createTarget(w, h, { depth: "buffer" })`, 24 bits, or `depthBits: 16` for half the memory (2 bytes a pixel against about 4, with 65,536 steps over the range). It starts cleared on every `into()` and is dropped at the end. `into()` a target without one inside a block draws in call order there.
- `mask()` and `filter()` inside a block draw what they wrap in call order, then put the result at the block's `at`, tested and not written whatever the mode. `depth()` inside `mask()` or `filter()` throws.
- GL code from outside spryte (`lines()`, `draw.raw`) draws without depth, in call order.
- Blocks nest; the one around comes back after, even if `fn` throws. `depth()` without a depth buffer throws with the fix in the message. In shared mode (inside PixiJS or Phaser) it throws: the host owns the depth buffer. On the Canvas 2D fallback `fn` runs in call order, with one warning.
- The code behind it loads with the first `depth()` call: a game that never calls it adds 140 bytes (brotli) to its bundle.

## Render targets

Offscreen images you draw into, then draw like any image: post-processing, glow, cached static layers, minimaps, trails.

```ts
const glow = draw.createTarget(160, 90);              // pixels
draw.into(glow, () => {                               // inside: target pixels, fresh transform and clips
  draw.sprites(spark, sparks, n, { tint: "#ffd36b" });
});                                                   // clear: transparent by default; null keeps contents
draw.blend("add");
draw.sprite(glow, 0, 0, { origin: [0, 0], scaleX: 2, scaleY: 2, smooth: true });
draw.disposeTarget(glow);                             // when you're done with it
```

- `into()` nests, and restores the outer transform, clips, alpha and destination afterwards, even if `fn` throws. The **blend mode and an active `withShader` are not reset**: they apply inside the target and stay as `fn` left them (`begin()` resets both each frame).
- Drawing a target into itself, disposing it while you're drawing into it, or making it larger than the GPU's `MAX_TEXTURE_SIZE` throws. Sizes must be whole pixels.
- Targets work on both backends. A real-GPU check confirms that drawing into a target and then drawing the target 1:1 gives the same pixels as drawing directly (`npm run test:browser`).
- After a WebGL context loss, target contents are blank (GPU memory is gone). Check `draw.contextLost`, or redraw targets each frame.
- `draw.createTarget(w, h, { format: "rgba16f" })` stores half floats, so values can pass 1: additive light that sums past white, bloom thresholds, dark gradients without banding. It needs WebGL2 with `EXT_color_buffer_float` or `EXT_color_buffer_half_float`; elsewhere, Canvas 2D included, you get an `rgba8` target. Read `target.format` for what you got, or ask first with `draw.supportsTarget("rgba16f")`. It costs width × height × 8 bytes. The canvas still shows 0 to 1, so map the values down (a tone-map shader) when you draw the target out. Since 0.13.
- `draw.createTarget(w, h, { depth: "buffer" })` gives the target a depth buffer for `depth()` blocks inside `into()`; `depthBits: 16` halves its memory. See [Depth](#depth-018). Since 0.18.

## Shaders

A custom fragment effect for everything drawn inside a scope: dissolves, outlines, palette swaps, water, CRT. WebGL2 only. On the Canvas 2D fallback, the draws happen without the effect, with one console warning.

```ts
const wave = draw.createShader(`
  uniform float time;
  vec4 effect(vec4 color, highp vec2 uv) { // return the pixel; premultiplied colour
    uv.x += sin(uv.y * 40.0 + time * 6.0) * 0.01;
    return source(uv) * color;            // source(uv) samples the image being drawn
  }
`);
wave.set("time", t);                      // float, or [x, y], [x, y, z], [x, y, z, w]; arrays and textures below
draw.withShader(wave, () => draw.sprite(hero, x, y));
```

- `color` is the draw's tint times alpha, premultiplied. Flash is applied after your effect.
- `uv` is in texture (atlas) space: a sprite in an atlas covers only its frame's corner of it, and on a render target `uv.y` runs bottom to top. `frameUv()` gives the position inside the drawn frame, (0, 0) top left to (1, 1) bottom right, so use it for anything shaped by position. Since 0.10; before that, pass the frame's atlas rect as a uniform.
- Declare `uv` as `highp vec2`, and keep any texture coordinate you compute in `highp`. Shaders run under `precision mediump float`, which is fp16 on many mobile GPUs: too coarse to address texels in images past about 1024 px. `source(uv)` takes a `highp` uv since 0.16. Before 0.16 it took a mediump one, so an effect sampled at fp16 on those GPUs whatever it declared; an unqualified `vec2 uv` still compiles and behaves that way.
- `rect()`, `line()` and `circle()` run the effect too, and `frameUv()` covers each of them from (0, 0) to (1, 1). The vector shapes (`polygon`, `polyline`, `roundRect`, `ring`) and `mesh` draw without the effect. (Up to 0.12.3 this page said "shapes get (0, 0)", which was wrong for both.)
- Shaders compile on first use. Errors throw with the driver's message, and line numbers refer to your source. A shader that fails to compile leaves the renderer as it was, and using it again throws again.
- `set()` affects only draws made after it, even inside the same scope.
- A shader switch (`withShader`) and a uniform change each end the batch: the sprites queued so far draw first. Since 0.16, `set()` with the value a uniform already has keeps the batch (numbers and arrays compare by value; a texture, or the same array object passed again, still ends it). To vary an effect per sprite, wrap the whole walk in one `withShader` and carry the per-sprite value in the draw (`each.user` on `sprites()`), rather than calling `set()` or `withShader` around each sprite.
- `set()` on a uniform the GLSL compiler removed (declared but never read) does nothing, whatever the value.
- Shaders compose with render targets: draw into a target, then draw the target through a shader for full-screen post-processing.
- `sprites()` inside `withShader` stays one instanced draw: spryte compiles your effect a second time against its per-copy program. Inside `effect`, only `source(uv)`, `color`, `uv`, `frameUv()` and `user()` (since 0.13) are guaranteed there, plus your uniforms (arrays and textures too, since 0.13). Frames across images still draw one quad per copy. Before 0.8, `sprites()` inside `withShader` always fell back to one quad per copy, which was correct but without the bulk speed-up.

### Uniform arrays and textures

Since 0.13, `set()` also takes a uniform array or a texture.

```ts
const fx = draw.createShader(`
  uniform vec4 pool[64];
  uniform sampler2D noise;
  vec4 effect(vec4 color, highp vec2 uv) {
    vec4 p = pool[int(frameUv().x * 63.0)];
    return source(uv) * color * p.a * texture(noise, frameUv()).r;
  }
`);
fx.set("pool", poolValues);                      // Float32Array or number[], 4 numbers per vec4, packed flat
fx.set("noise", noiseCanvas, { smooth: true });  // image, canvas, ImageBitmap or render target
```

- Arrays: `float`, `vec2`, `vec3` and `vec4` arrays, packed flat, so `pool[1]` starts at index 4. spryte reads the declared type from the compiled shader. The length must be a whole number of elements and at most the declared size, or `set()` throws an error naming the uniform. A shorter array sets the first elements only. spryte reads the array when the batch draws, so after changing its contents call `set()` again: that also draws the queued sprites with the old values first.
- Four numbers on a `float[4]` set the array. On a plain `vec4` they set the vector, as before. One element by name, `set("pool[2]", [x, y, z, w])`, works as before too, and an array there fills from that element on.
- Textures: a `sampler2D` takes anything `draw.sprite` takes as an image. Read it with `texture(name, uv)`, where `uv` runs 0 to 1 across the whole texture, from the top row of an image but from the bottom row of a render target. Colours are premultiplied. Filtering is nearest unless you pass `{ smooth: true }`.
- A shader can't sample the render target it draws into: `set()`, `withShader` or `into()` throws when that would happen.
- Images upload premultiplied, so a pixel's colour is multiplied by its alpha and lost where alpha is 0. For data packed into RGBA (timings, indices), mark the image with `asData(image, { premultiply: false })` before its first use (0.16+): it uploads with straight alpha under either blend space. That works for an `<img>`; a canvas already stores premultiplied pixels, and an `ImageBitmap` needs `createImageBitmap(blob, { premultiplyAlpha: "none" })`. Read such an image with `texture()` in a shader: drawn as a sprite, straight alpha blends wrong. Before 0.16 every upload was premultiplied.
- Each `sampler2D` gets its own texture unit from 8 up, because units 0 to 7 hold the sprites in a batch. WebGL2 guarantees 16 units, so a shader can count on 8 textures. A shader that reads more textures than the GPU has units for throws when first used.
- Wrong values are checked when the shader is first used inside `withShader`, and at `set()` while it is in use. A wrong kind throws too: a texture on a `float`, or an array on a `sampler2D`.

An overlay that only darkens or tints the screen, such as a vignette, needs no target: draw a `rect()` over the view inside `withShader` and shape it with `frameUv()`.

```ts
const vignette = draw.createShader(`
  uniform float strength;
  vec4 effect(vec4 color, highp vec2 uv) {
    float d = distance(frameUv(), vec2(0.5));   // 0 at the centre of the rect, about 0.7 in its corners
    return color * clamp(d * strength, 0.0, 1.0);
  }
`);
vignette.set("strength", 1.2);
drawWorld();
draw.withShader(vignette, () => draw.rect(0, 0, 320, 180, "#000")); // the view's logical size
```

## Inside another engine: createSharedRenderer(gl, options?)

spryte on a WebGL2 context another engine owns, to draw the heaviest parts of a frame (bullets, particles) inside that engine's frame and draw order, on one GPU context with no overlay canvas. `options` has `smooth` and `borrow`. It returns `{ draw, target(framebuffer, width, height) }`.

```ts
const shared = createSharedRenderer(gl);        // inside the host's slot for foreign drawing: creation changes GL state
// each frame, in that slot:
shared.target(hostFramebuffer, width, height);  // if the host's destination changed (null: the canvas)
shared.draw.begin(null, width, height, 1);      // null: draw over the host's frame
shared.draw.transform(a, b, c, d, e, f);        // the host's camera
shared.draw.sprites(bullet, positions, count);
shared.draw.end();
```

- At `begin()` spryte binds its own program, vertex array and blend state, and resets depth test, face culling, colour mask and `UNPACK_FLIP_Y` (from 0.18, the whole fixed state listed in `docs/architecture.md`, the same set `draw.external` restores). It keeps the host's scissor and stencil, so a camera viewport or mask applies to spryte too, and its own `clip()` intersects the host's scissor. At `end()` it gives the host's scissor back and unbinds sampler objects, which would otherwise override the texture filtering of a host written for WebGL1. It does not restore the host's program, vertex array, texture bindings or viewport: the host must rebind what it needs after the slot, as engines with cached GL state do (Phaser does).
- Context loss belongs to the host: it must `preventDefault` on `webglcontextlost` for the browser to restore the context. spryte listens to both events without claiming them, draws nothing while lost, and rebuilds its GPU objects at the first `begin()` after the restore, inside the host's slot, even when the loss and restore both happened between two frames.
- `borrow(image)` lends spryte the host's own GPU texture for an image, so a texture both draw isn't uploaded twice. Return `{ texture, width, height, flipY }`, or null for spryte to upload its own copy. spryte asks once per image per frame, so a texture the host frees or re-creates is never drawn stale; keep it cheap. (Added in 0.6, where it was asked once per image and the answer kept; from 0.7 it is asked every frame.) The texture must hold premultiplied alpha. spryte never writes to or deletes it. `spryte/phaser` and `spryte/pixi` set it up for you.
- The separate export costs nothing in apps that don't use it, and an app that only uses it never loads the Canvas 2D fallback.

### Phaser 4: `spryte/phaser`

```ts
import { createPhaserContext, spryteExtern } from "spryte/phaser";

const game = new Phaser.Game({ type: Phaser.WEBGL, ...createPhaserContext(), scene: Bullets });
class Bullets extends Phaser.Scene {
  create() {
    const extern = this.add.extern().setDepth(5); // spryte draws at this depth
    spryteExtern(extern, (draw) => draw.sprites(bullet, positions, count));
  }
}
```

| Function | |
| --- | --- |
| `createPhaserContext(canvas?, attributes?)` | A WebGL2 context for Phaser to run on (Phaser makes WebGL1 by itself), with `shimShaders` installed. Spread the result (`canvas`, `context`) into the game config. `attributes` default to Phaser's: opaque, antialiased, premultiplied, with a stencil buffer. |
| `spryteExtern(extern, render, options?)` | `render(draw)` runs each frame in the Extern's slot, with the Extern's `calcMatrix` (camera and any Container) applied, so coordinates are Phaser's world. Filters on the Extern or camera, camera viewports and `Stencil` masks apply. Returns `{ draw, dispose }`; `draw` exists from the first frame on, and `dispose` runs when the Extern is destroyed. |
| `shimShaders(gl)` | Translates Phaser's GLSL ES 1.00 shaders to ES 3.00 as they compile. Without it, on a WebGL2 context Phaser 4.2.1's `Gradient`, noise objects with `noiseNormalMap` and `smoothPixelArt` fail to compile, since `OES_standard_derivatives` is a WebGL1 extension. Your own ES 1.00 shaders go through it too; ones that declare `#version 300 es` pass through. |

Images Phaser loaded draw from Phaser's own GPU textures: pass `this.textures.get(key).getSourceImage()`. From spryte 0.6; earlier versions upload their own copy of every image.

Tested with Phaser 4.2.1 (`npm run test:phaser` runs the example's real-GPU checks). Phaser 3 has an `Extern` with a different callback and state handling; it isn't supported.

### PixiJS v8: `spryte/pixi`

```ts
import { RenderContainer } from "pixi.js";
import { spryteContainer } from "spryte/pixi";

// spryte draws where the container sits in the scene: over what's added before it, under what's added after.
app.stage.addChild(spryteContainer(new RenderContainer({}), (draw) => draw.sprites(bullet, positions, count)));
```

| Function | |
| --- | --- |
| `spryteContainer(container, render, options?)` | `render(draw)` runs each frame in the `RenderContainer`'s slot, in the container's local coordinates: its transform, its parents' and its render group's apply. Masks, render textures and filters apply; a `RenderContainer` has no bounds, so give a filtered container a `filterArea`. Afterwards the helper resets Pixi's cached GL state, so Pixi rebinds what it needs. Images Pixi has uploaded (`texture.source.resource`) draw from Pixi's own GPU textures, and stay marked as used, so Pixi's texture GC keeps them. Returns the container, with `spryte: { draw, dispose }`; `dispose` runs when the container is destroyed. The container's alpha, tint and blend mode don't apply: set them in `draw` calls. |

Needs Pixi's WebGL renderer, which runs on WebGL2 (`preference: "webgl"`; WebGPU isn't supported). Tested with PixiJS 8.22.0 (`npm run test:pixi` runs the example's real-GPU checks).

## Raw GPU code mid-frame: external and lend (0.18+)

`draw.external(run)` runs your own GPU code between two draws, in draw order: what `run` draws lands over everything drawn before it and under everything drawn after. `draw.lend(key, texture, width, height, { flipY })` draws a GL texture spryte doesn't own as an image. Together they put three.js (or any WebGL2 code) on spryte's context with no copy:

```ts
import { ExternalTexture } from "spryte";
const view = new ExternalTexture();
const rt = new THREE.WebGLRenderTarget(320, 180);
THREE.ColorManagement.enabled = false;          // three.js writes linear light into targets otherwise: too dark here
const three = new THREE.WebGLRenderer({ canvas, context: draw.raw.gl }); // the same WebGL2 context
three.outputColorSpace = THREE.LinearSRGBColorSpace;
// each frame:
draw.begin("#000", w, h, dpr);
draw.sprite(sky, 0, 0);
draw.external(() => {
  three.resetState();               // three.js caches GL state: spryte changed it
  three.setRenderTarget(rt);
  three.render(scene, camera);
  three.setRenderTarget(null);
});
draw.lend(view, three.properties.get(rt.texture).__webglTexture, 320, 180, { flipY: true });
draw.sprite(view, 0, 0, { origin: [0, 0] });
draw.end();
```

- WebGL2: `external` submits what's queued, unbinds spryte's sampler objects on units 0 to 7 (so `run`'s own texture filtering applies), and calls `run(draw.raw)`. After it, spryte binds again its program, vertex array, blend (`FUNC_ADD`, the current mode's `blendFunc`), the current destination (a render target inside `into()`, else the canvas or the host's framebuffer) and its viewport, the scissor for the current `clip()`, and the fixed state in `docs/architecture.md`. So `run` may change any GL state, but must not leave a texture spryte draws into bound to a unit. Skipped while the context is lost.
- Canvas 2D: `run` gets the current context (a render target's inside `into()`) between `save()` and `restore()`.
- `lend` keys a texture to an `ExternalTexture`, which every image draw then takes (`draw.sprite(view, ...)`, `draw.sprite({ image: view, x, y, w, h }, ...)`). `width` and `height` are the texture's pixels; source rectangles count from its top-left corner. `flipY: true` is for a texture stored bottom row first, as anything rendered into a framebuffer is. spryte never uploads to or deletes it. Lend again with a new texture or size to replace it; `draw.invalidate(view)` forgets it. Drawing an `ExternalTexture` before it's lent throws. The texture should hold premultiplied alpha. Canvas 2D skips lent textures.
- Lend after each render: after a context loss and restore, three.js makes a new texture for the target, and `lend` costs nothing when the texture and size are unchanged. The guide on debuff.jp (`/spryte/three-js`) and `examples/three` (`npm run example:three`, `npm run test:three`) have the whole setup. three.js is a dependency of the example only.
- `@debuffjp/core` games get both through `game.draw` with no core change; `ExternalTexture` comes from `spryte` itself.
- Inside `createSharedRenderer` both work the same, and `external` gives back the host's framebuffer, scissor (intersected with the current clip) and stencil test.

## Diagnostics and escape hatches

`kind` (`"webgl2"` or `"2d"`), `contextLost`, `quads` (submitted this frame), `drawCalls` (GPU draw calls this frame on WebGL2; one per quad on Canvas 2D), and `raw` (`{ kind: "webgl2", gl }` or `{ kind: "2d", ctx }`). If you mix raw calls with `draw` calls, restore the state you change.

**GPU time** (0.8+): `gpuTimer(draw)` measures how long the GPU spends on what you draw between its `begin()` and `end()`, to tell a GPU-bound frame (draw less) from a CPU-bound one (simulate less). `ms` is smoothed, arrives a few frames late and never blocks; it is `undefined` until the first result, and wherever timing isn't available: Canvas 2D, and browsers without `EXT_disjoint_timer_query_webgl2` (in practice everything but Chromium on desktop). One GPU timer can run at a time, so inside a host engine or alongside a profiler that already times the frame, frames are skipped. Separately imported, so it costs nothing unless you use it.

```ts
import { gpuTimer } from "spryte";
const gpu = gpuTimer(draw);
// each frame:
gpu.begin();
draw.begin("#000", w, h, dpr);
// ...draw...
draw.end();
gpu.end();
console.log(gpu.ms); // e.g. 1.5, or undefined
```

## Resource ownership

- spryte never owns your images. Textures are cached per image object and dropped by `invalidate(image)` or `dispose()`.
- Text textures are owned by the text cache and evicted automatically.
- After a WebGL context loss, drawing is skipped. On restore, GPU objects are recreated and images re-upload on first use. You don't need to do anything.
