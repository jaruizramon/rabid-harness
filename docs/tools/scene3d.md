# scene3d

> Build a Three.js scene one piece at a time: parametric building/city/figure generators, raw parts, carving and ramps, then emit a self-contained HTML page with previews.

## Source

- Entry: `packages/coding-agent/src/tools/scene3d.ts` (style grammar in `scene3d-styles.ts`)
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/scene3d.md`
- Registration: `packages/coding-agent/src/tools/index.ts` (`BUILTIN_TOOLS`), `tools/builtin-names.ts`.
- Emitted page: one HTML file, `three.min.js` from the same directory or a CDN, orbit + WASD walk camera, instanced window grids.

## Ops

| Op         | Purpose                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------- |
| `city`     | Whole street grid in one call: streets, pads, lots, landmark tower, parks, furniture.        |
| `massing`  | Tower from a style (setbacks, crown, mast, windows), 12–600 wide, 40–5000 tall.              |
| `building` | House/structure shell with floors, walls, partitions, stairs, windows, roof; optional cutaway. |
| `figure`   | Human body from the 8-head canon.                                                           |
| `part`     | Literal pieces: `{tag, shape, w, h, d, x, y, z, material, color, on, ...}`.                  |
| `windows`  | Replace a part's facade grid: `on`, `rows`, `cols`.                                          |
| `cornice`  | Cornice band on a part: `on`, `height`, `overhang`, `material`.                              |
| `door`     | Door leaf on a wall: `on`, `width`, `height`, `color`.                                       |
| `mast`     | Antenna on a roof: `on`, `height`, `width`, `material`.                                      |
| `carve`    | Punch a real opening through a box: `on`, `side`, `width`, `height`, `bottom`, `depth` (niche). |
| `slice`    | Turn a box into a wedge ramp: `on`, `side`, `drop` or `angle`.                               |
| `curve`    | Arc of segments: `segments`, `radius`, `sweep`, `start`, `h`, `d`.                           |
| `view`     | Compact state report (counts, bounds, last emit); `tag` lists matching parts.                |
| `validate` | Structural problems: unparented, degenerate, occluder, sliver, coplanar, duplicate, overlap. |
| `reset`    | Clear the scratchpad (scene part cap returns to 600).                                        |
| `emit`     | Write the HTML page: `path`, `preview` (renders eye + aerial screenshots).                   |

## Geometry

| Shape      | Fields                                                                 |
| ---------- | ---------------------------------------------------------------------- |
| `box`      | `w h d`                                                                |
| `cylinder` | `w h d`, `sides`                                                       |
| `cone`     | `w h d`, `sides`                                                       |
| `frustum`  | `w h d`, `topWidth`, `sides`                                           |
| `sphere`   | `w h d`                                                                |
| `capsule`  | `w h d`                                                                |
| `wedge`    | ramp: `high` (tall side), `lift` (low-edge height)                     |
| `dome`     | lathe: `profile` = `onion`/`bell`/`hemisphere`/`ogee`/`pointed`        |

Placement is `x` (centre), `y` (bottom face), `z` (centre); size is `w`/`h`/`d`; rotation is
`rotX`/`rotY`/`rotZ` in degrees. Materials: `stone`, `glass`, `metal`, `window`, `accent`
(`accent` takes `color` as `#rrggbb`; `0x…` is normalised, anything else is rejected).
Attachment is `on: "<tag>"` (the part is placed against that host), `mount`, `align`.

## Strict arguments

An undeclared field is rejected by name (`d_z` → "did you mean `z`?"), and a declared field
that the op does not read is rejected with the op's field list (`city` given `width`/`depth`
names `blocksX`/`blocksZ`). Nothing is silently dropped.

## Scene rules

- `MAX_PARTS` is 600 for hand-built scenes; `city` raises the cap for its own plan (up to 3000)
  and restores 600 on `reset`.
- Validation is structural, not aesthetic: floating parts, thin slivers (floor capped at 0.5),
  same-facing coplanar faces, duplicate boxes, two masses in one volume, a mass standing in a
  `_park`. `emit` drops exact duplicates and reports what it dropped.
- Window grids emit as instanced meshes (one draw call per tone), with per-instance colours on
  the facade frames, so a city with tens of thousands of panes stays cheap.

## Emit

`emit` writes the page and, with `preview: true`, returns two screenshots (eye level and
aerial) rendered in headless Chromium. The reply `wrote N parts to <path>` is the proof that the
file exists; the page carries an orbit camera (drag, wheel) and a click-to-enter WASD walk
camera (Shift runs, Esc returns to orbit).

## Example

```json
{"op":"city","blocksX":17,"blocksZ":9,"seed":2,"parks":2,"detail":"relief"}
{"op":"emit","path":"city.html","preview":true}
```

```json
{"op":"part","parts":[{"tag":"hill","shape":"dome","profile":"hemisphere","w":26,"h":10,"x":-14,"y":0,"z":0,"material":"accent","color":"#4f7a3a"}]}
{"op":"slice","on":"hill","side":"front","drop":2}
{"op":"carve","on":"wall","width":3,"height":4,"bottom":0}
```
