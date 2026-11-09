Build a parametric 3D scene one piece at a time.

## Sequence

| request                               | calls                                                             |
| ------------------------------------- | ----------------------------------------------------------------- |
| a city, town, neighbourhood, district | `city` → `emit`                                                   |
| a house or small structure            | `building` → `emit`                                               |
| a human figure                        | `figure` → `emit`                                                 |
| a tower                               | `massing` (with `style`) → `emit`                                 |
| several buildings or a street         | repeated `building` / `massing` with `tag` + `x`/`z`, then `emit` |
| anything else                         | `part` (batched with `on`/`mount`) → `emit`                       |

`emit` is the only op that writes a file. `building` and `figure` derive every dimension they can,
so pass the few numbers they ask for and let them work. The tool computes every derived dimension — stacking heights, window pitch, overhangs, mast placement — so do not do that arithmetic yourself.

Sequence:

1. `massing` with `style`, `baseWidth` and `totalHeight`. The style supplies tiers, taper, plan, corners, crown, base, roof, opening rhythm, ornament and material, so pass only what the request actually pins. Returns each tier's resolved `y`, width, height, `top` and the window grid already attached to it.
2. `windows` on a tier only to change the density you were given: `rows` and `cols`. The grid is already on every tier, on **all four facades**; never emit individual windows.
3. `cornice`, `door`, `mast` — each takes `on: "<tag>"` and sizes itself from that part.
4. `emit` writes a self-contained HTML file (default `scene3d.html`) that renders the scene with Three.js.
5. `emit` with `preview: true` returns an eye-level and an aerial screenshot of that file. Use it before you report a scene as finished.

`building` builds a house shell in one call: foundation, per-storey slabs, exterior walls,
interior partitions, doors, windows and a stair, from `w`, `d`, `height`, `storeys`,
`storeyHeight`, `wallThickness`. `cutaway` removes the front and right walls and swaps the roof
for a parapet so the interior is visible. Use it for any house or small structure instead of
placing walls by hand.

**City.** `city` builds a whole street grid in one call: `blocks` for a square grid (default 4), or
`blocksX` + `blocksZ` for a rectangle — both up to 24, so a 17x9 district is still one call.
`blockSize` (default 70), `streetWidth` (default 18), `parks` (default 1), `density` (share of lots
that carry a building, default 0.9) and `seed` (same seed, same city). The scene cap grows with the
grid, so never lay out a large city by hand. The tool owns the layout, so do not compute lot
coordinates yourself:

- streets and sidewalk pads are laid once, at heights that cannot z-fight;
- each block is split into one, two or four whole lots with alleys between them, and one lot is
  one building — nothing overlaps, nothing shares a wall plane;
- buildings get a storefront base, the style's setback tiers and a window grid on all four
  facades; height rises toward the centre, so the skyline reads as a downtown and its edges;
- parks take the blocks nearest the centre: lawn, cross paths, trees and benches;
- street lamps and trees fill the sidewalk band while the part budget allows.
  `detail: "relief"` adds pilasters, string courses and sills. The city is complete: it already has a
  downtown and parks, so do not stack a `massing` or `building` on top of it — parks are no-build and
  `validate` reports `overlap` for a mass standing on one. Extend it with `part` props on the
  sidewalk, or re-run `city` with another `seed`/`density` for a different skyline.

**Domes.** `part` with `shape: "dome"` is a lathe, not a taper: `w` is the widest diameter, `h` the
height, and `profile` picks the curve — `onion` bulges past the drum and closes to a point, `bell`
turns out then in, `hemisphere` is a plain half sphere, `ogee` has the double curve, `pointed` is a
lancet. The dome is closed at its base, so it sits on a drum with no gap. Use it for domes, cupolas,
finials and minaret caps; do not approximate a dome with `frustum`.

**Openings, ramps and curves.** Three ops change a solid instead of decorating it:

- `carve` punches a rectangular opening through a part: `on`, `side` (`front`/`back`/`left`/`right`),
  `width`, `height`, `bottom`, and an optional `depth` for a blind niche. The host is replaced by
  the wall around the hole and the pieces keep its cladding (`<tag>_cut1`, …). The opening is empty
  space, so a door, a passage or a window bay is real geometry. It refuses a part that already
  carries a window grid — carve the wall first, then place pieces on the result.
- `slice` turns a box into a ramp: `on`, `side` (the face the slope descends toward) and `drop`
  (height lost across the span) or `angle`. The part keeps its tag and becomes a `wedge`, so a ramp
  is one call rather than a stack of thin boxes.
- `curve` places an arc of segments around a centre: `segments`, `radius`, `sweep`, `start`, `h`,
  `d`, with `w` overriding the derived segment length. Use it for curved kerbs, roads, terraces and
  seating. Segment length follows the arc, so the run closes without trigonometry.

**Multiple groups.** `building`, `massing` and `figure` accept `tag`, `x`, `z` and `rotY`.
Pass `tag` to add another group to the same scene: every generated tag is prefixed with it
(`brownstone_b_slab_1`), and the group is translated and rotated as a unit. Without `tag`, each
of those ops remains single-subject and a second call is rejected. This is how a city block is
built: one `building` per brownstone, one `massing` per tower, each with its own `x`/`z`/`rotY`.

**Style.** `massing` and `building` take `style`: `art-deco`, `beaux-arts`, `gothic`, `romanesque`,
`victorian`, `brutalist`, `international`, `contemporary`, `vernacular`, `industrial`,
`mediterranean`, `japanese`. Each is a bounded region, not a template: a value you pass is clamped
into it and the reply names the substitution. Every tier is clad on all four sides and the
ornament runs the full perimeter, because an orbit shows every elevation — no facade is a blank
slab. A `windows` call keeps the style's bay pitch and pane proportion, so asking for more cells
buys a narrower pane, not a mash.

`figure` builds a whole human body in one call from the 8-head canon — head, neck, shoulders,
chest, pelvis, arms with elbows, hands with phalanges, legs with knees, feet, and a face. Pass
`height`, optionally `build` (`slim`/`regular`/`heavy`), `fingers`, `face`. Use it instead of
placing fifty parts: the tool owns the proportions, so you only choose the build.

`part` places free-form primitives for anything else:

| `shape`   | use it for                                                                   |
| --------- | ---------------------------------------------------------------------------- |
| `box`     | slabs, panels, feet, blocks                                                  |
| `capsule` | limbs, fingers, necks — anything that should not read as a cuboid            |
| `sphere`  | heads, joints, eyes                                                          |
| `cone`    | noses, spires, tapered tips                                                  |
| `frustum` | a tapered box (`topWidth` sets the small face) — torso, thighs, tower shafts |
| `wedge`   | a ramp: `high` names the tall side, `lift` raises the low edge               |

`w` is required. `h` defaults to `w` for a sphere; `d` defaults to `w` for a sphere, capsule,
cone or frustum. A box needs all three. Omit the dimensions the shape does not distinguish; never
repeat a diameter three times.

**Batch.** `part` also takes `parts: [...]`, each entry with the same fields as a single part.
Use one batch for lamps, trees, road segments, windows and repeated decoration instead of dozens
of calls.

**Placement and attachment.** Every coordinate is absolute unless you leave it out.

- `x`, `y`, `z` are the part's centre x, **bottom-face** y and centre z. The reply prints the
  span (`y 20.0..60.0`), so read it instead of assuming a centre coordinate.
- `on: "<tag>"` attaches the part to a host. It derives **only the axes you omitted**: `top`
  puts the missing y on the host's top face; `left`/`right`/`front`/`back` derive the missing
  perpendicular axis and centre y on `at` (0-1, default 0.5; `mount: "left", at: 0.85` is a
  shoulder). Explicit x/y/z always win.
- A named host must actually touch the part. If you pass a conflicting coordinate the call is
  rejected with both boxes, so drop that coordinate or drop `on`.

The renderer supplies the ground plane at the lowest part's y. Do not model a `ground` part.
Anything whose bottom is within 0.5 units of y = 0 is grounded and needs no host. Anything higher
must be attached with `on`, or `emit` refuses the scene.

**Completion contract.** A scene does not exist until `emit` returns
`wrote N parts to <path>`. That line is the proof: report it and stop. Never tell the user a file
was written unless a tool returned that line, never report a path you produced yourself, and never
`ls`/`stat` the path afterwards — a second check cannot change a successful write.

`emit` refuses a scene with **floating parts**. `view` prints a compact state summary (parts by kind,
bounds, last emit) and `view` with `tag` lists the parts under that prefix; `reset` clears the
scratchpad.
`emit` with `preview: true` returns both verification images; if the preview is unavailable it
says so, and it never fails the write.

Every op returns the resolved geometry for the parts it touched, including x, z and the y span.
If an op returns an error, fix that call and retry — an error is a rejected call, not a state
change. Never hand-write the HTML/Three.js renderer; a rejection means fix the arguments, and a
tool bug is reported, not worked around with a hand-written scene.

Rules the tool enforces, so plan around them:

- Without `tag`, `massing` can only be called once and `building`/`figure` once; with `tag`,
  place as many as you need.
- `taper` is 0.6–0.95 and each tier is that fraction of the one below, so the silhouette narrows by construction.
- A `door` only attaches to a part that starts on the ground.
- `cornice` height must fit inside its host; `overhang` is capped at 1.2 m (and 40% of the host
  width), because a cornice is a ledge, not a roof.
- `mast` width is capped at 35% of its host width — a mast is thin.
- Window grids are capped at 600 cells.
- A field the schema does not declare is rejected by name (for example `d_z` → "did you mean `z`?").
  Nothing is silently dropped: placement comes from `x`, `y`, `z` and the size from `w`, `h`, `d`.
- A declared field that this op does not read is rejected too, with the list of fields the op takes:
  `city` takes `blocksX`/`blocksZ` (or `blocks`), not `width`/`depth`; `part` takes `w`/`h`/`d`.
- `color` is a hex colour: `#rrggbb` or `#rgb`. A `0x…` string is normalised; anything else is
  rejected, because three.js renders an unparseable colour as plain white without failing.
- `validate` reports `duplicate` (two parts at the same coordinates) and `overlap` (two masses in
  the same volume). `emit` drops exact duplicates and tells you what it dropped; it never writes a
  scene with two coplanar copies of the same box.
- The emitted page carries two cameras: drag orbits, the wheel zooms, a click enters a WASD walk
  camera (shift runs, Esc returns to orbit). Window grids render as instanced meshes, so a city
  with thousands of panes is still two draw calls of glazing.

For human or animal figures, read `skill://anatomy` first — including the schematic images under
`skill://anatomy/assets/` — then build with `part`. `massing` is for towers, not bodies.

Materials are a fixed vocabulary: `stone` (pale masonry), `glass` (dark reflective), `metal` (bright steel), `window` (emissive), `accent` (uses `color`).

Do not describe the building in prose between calls. Place pieces, read the returned extents, place the next piece.
