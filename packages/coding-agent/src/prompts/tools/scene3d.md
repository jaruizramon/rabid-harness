Build a parametric 3D scene one piece at a time.

## Sequence

| request | calls |
|---|---|
| a house or small structure | `building` → `emit` |
| a human figure | `figure` → `emit` |
| a tower | `massing` → `windows`/`cornice`/`door`/`mast` → `emit` |
| anything else | `part` (with `on`/`mount`) → `emit` |

`emit` is the only op that writes a file. `building` and `figure` derive every dimension they can,
so pass the few numbers they ask for and let them work. The tool computes every derived dimension — stacking heights, window pitch, overhangs, mast placement — so do not do that arithmetic yourself.

Sequence:

1. `massing` once: `tiers`, `baseWidth`, `taper`, `totalHeight`. Returns each tier's resolved `y`, width, height and `top`. Lower tiers are taller, so the shaft dominates as in real setback towers.
2. `windows` on a tier: `rows` and `cols`. The pitch is computed and the renderer expands the grid; never emit individual windows.
3. `cornice`, `door`, `mast` — each takes `on: "<tag>"` and sizes itself from that part.
4. `emit` writes a self-contained HTML file (default `scene3d.html`) that renders the scene with Three.js.

`building` builds a house shell in one call: foundation, per-storey slabs, exterior walls,
interior partitions, doors, windows and a stair, from `w`, `d`, `height`, `storeys`,
`storeyHeight`, `wallThickness`. `cutaway` removes the front and right walls and swaps the roof
for a parapet so the interior is visible. Use it for any house or small structure instead of
placing walls by hand.

`figure` builds a whole human body in one call from the 8-head canon — head, neck, shoulders,
chest, pelvis, arms with elbows, hands with phalanges, legs with knees, feet, and a face. Pass
`height`, optionally `build` (`slim`/`regular`/`heavy`), `fingers`, `face`. Use it instead of
placing fifty parts: the tool owns the proportions, so you only choose the build.

`part` places one free-form primitive for anything else:

| `shape` | use it for |
|---|---|
| `box` | slabs, panels, feet, blocks |
| `capsule` | limbs, fingers, necks — anything that should not read as a cuboid |
| `sphere` | heads, joints, eyes |
| `cone` | noses, spires, tapered tips |
| `frustum` | a tapered box (`topWidth` sets the small face) — torso, thighs, tower shafts |

**Attachment.** `on: "<tag>"` binds a part to another and the tool computes the position:

| `mount` | where the part goes |
|---|---|
| `top` (default) | on the host's top face |
| `bottom` | under the host |
| `left` / `right` | beside the host, centred on `at` of its height |
| `front` / `back` | in front of / behind the host, centred on `at` of its height |

`at` is 0-1 (default 0.5). `mount: "left", at: 0.85` is a shoulder; `mount: "front", at: 0.6` is a
nose. A limb attached with a side mount hangs beside the host instead of growing out of its top.

Every part above `y = 0` must be attached with `on`, or `emit` refuses the scene.

**Completion contract.** A scene does not exist until `emit` returns
`wrote N parts to <path>`. Never tell the user a file was written unless a tool returned that
line, and never report a path you produced yourself.

`emit` refuses a scene with **floating parts**: anything above `y = 0` must sit exactly on another
part's top face with overlapping footprints. `view` prints the scratchpad; `reset` clears it.

Every op returns the resolved geometry for the parts it touched. If an op returns an error, fix that call and retry — an error is a rejected call, not a state change.

Rules the tool enforces, so plan around them:

- `massing` must come first and can only be called once; a scene with existing parts rejects it.
- `taper` is 0.6–0.95 and each tier is that fraction of the one below, so the silhouette narrows by construction.
- A `door` only attaches to a part that starts on the ground.
- `cornice` height must fit inside its host; `overhang` is capped at 40% of the host width.
- `mast` width is capped at 35% of its host width — a mast is thin.
- Window grids are capped at 600 cells.

For human or animal figures, read `skill://anatomy` first — including the schematic images under
`skill://anatomy/assets/` — then build with `part`. `massing` is for towers, not bodies.

Materials are a fixed vocabulary: `stone` (pale masonry), `glass` (dark reflective), `metal` (bright steel), `window` (emissive), `accent` (uses `color`).

Do not describe the building in prose between calls. Place pieces, read the returned extents, place the next piece.
