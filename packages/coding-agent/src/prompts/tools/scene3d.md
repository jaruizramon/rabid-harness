Build a parametric 3D scene one piece at a time.

`part` **`y` is the bottom face**, not the centre: a wall at `y = 5` floats. Put a grounded wall
at `y = 0`, or omit `y` and let `on` derive it. A batch is atomic — if one entry is rejected,
none of that batch is kept; fix the named entry and resend it.

**Before a round tower:** `part` shape `cylinder` is a round straight shaft; `frustum` is a
**tapered polygon** (`sides` defaults to 4, `topWidth` is the top width, not a fraction). A
cylindrical tower is `cylinder`, not `frustum`.

**Before a ring of pieces:** fins, legs, bolts, columns or portholes around a shaft are
`on: "<shaft>"` + `radial: N`, never hand-typed x/z. The tool spaces the copies evenly, puts
each one's inner face on the shaft (sunk 0.01 so it joins) and turns it outward, and returns
tags `<tag>_1..<tag>_N`. A box of `w` x `d` has its **depth `d` radial and its width `w`
tangential** — read the returned positions instead of computing angles.

**A scene is a set of separate elements, not one connected solid.** Nothing has to touch
anything else. `on` is for a piece that is *physically part of* another piece (a window in a
wall, a mast on a roof, a prop on a slab). Two buildings, a lamp across the street, a drone
above the crowd, a hovering platform and a distant cloud are each their own element: give them
their own `tag` and coordinates, and no host.

- Bottom at `y <= 0.5` (on the ground): no `on`, no `free`. Just place it.
- Raised and carried by another piece: `on: "<tag>"`.
- Raised and carried by nothing (hovering, flying, suspended): `free: true`. It is exempt from the
  attachment rule, the ground plane ignores it, and `view` lists it as free. `free` and `on`
  together are rejected: pick one.
- Furniture and props rest on something: a sofa on the floor slab, a vase on a shelf, a leaf in
  its pot. Use `on: "<surface>"` with your `x`/`z` and **omit `y`** — the tool sets it to the
  surface top. A `free` part hovering at most 0.5 above a surface it overlaps is rejected, and the
  batch rolls back, with the `on` that fixes it.

Never invent a bridging slab, pillar or "support" brush only to make `emit` accept a piece. If the
piece is meant to stand alone, mark it `free`. Pieces that belong together as one subject (a
tower, a house, a figure) still use `massing`/`building`/`figure` with a `tag` so they move as a unit.

## Sequence

| request                               | calls                                                             |
| ------------------------------------- | ----------------------------------------------------------------- |
| a city, town, neighbourhood, district | `city` → `emit`                                                   |
| a house or small structure            | `building` → `emit`                                               |
| a human figure                        | `figure` → `emit`                                                 |
| a rectangular tower                  | `massing` (with `style`) → `emit`                                 |
| a round tower or a tower cluster      | `part` with `cylinder` shafts + cylinder bands → `emit`           |
| several buildings or a street         | repeated `building` / `massing` with `tag` + `x`/`z`, then `emit` |
| a playable map / level                | `part` floor + walls + labelled zones → `groom` → `emit`          |
| a machined or organic object (holes, bevels, threads, lofts) | `sculta` with a Sculta-Pipe `code` → `emit` |
| anything else                         | `part` (batched with `on`/`mount`) → `emit`                       |

`emit` is the only op that writes a file. `building` and `figure` derive every dimension they can,
so pass the few numbers they ask for and let them work. For an interior or level, add **floor
solids** — the renderer's ground is not a playable floor — and judge the layout from the **aerial**
preview; use the page's click-to-walk camera for a player view, not the eye preset. The tool computes every derived dimension — stacking heights, window pitch, overhangs, mast placement — so do not do that arithmetic yourself.

Sequence:

1. `massing` with `style`, `baseWidth` and `totalHeight`. The style supplies tiers, taper, plan, corners, crown, base, roof, opening rhythm, ornament and material, so pass only what the request actually pins. Returns each tier's resolved `y`, width, height, `top` and the window grid already attached to it.
2. `windows` on a tier only to change the density you were given: `rows` and `cols`. The grid is already on every tier, on **all four facades**; never emit individual windows.
3. `cornice`, `door`, `mast` — each takes `on: "<tag>"` and sizes itself from that part.
4. `groom` for a playable level: it path-traces the labelled floor and reports blocked zones. `emit` runs the same groom and refuses to write a spawn scene whose ground anchors are in different components. Label the zones (`spawn`, `mid`, `catwalk`, `courtyard`, `path`), the floor (`floor`) and the walls (`wall`); carve a 1.0–1.6 m opening on every edge.
5. `emit` writes a self-contained HTML file (default `scene3d.html`) that renders the scene with Three.js. It warns when the path previously held a different part count; one path per scene, and `reset` between scenes. A cutaway building's eye preview now sits inside the largest floor.
6. `emit` with `preview: true` returns a three-quarter and an aerial screenshot of that file. Use it before you report a scene as finished. To share the file, allocate a port with `free-port` (8080/8090/37900 are reserved); for a phone, bind `0.0.0.0` and use the tailnet DNS/IP.

`building` builds a house shell in one call: foundation, per-storey slabs, exterior walls,
interior partitions, doors, windows and a stair, from `w`, `d`, `height`, `storeys`,
`storeyHeight`, `wallThickness`. `partitions` defaults to **false for a cutaway** (use one open room for a kitchen/dirty room) and true for a closed house; set `partitions: false` to remove the centre cross-walls. `cutaway` removes the front and right walls and swaps the roof
for a parapet so the interior is visible. Use it for any house or small structure instead of
placing walls by hand.

**Navigation groom.** `groom` builds a clearance grid over the labelled floor, treats walls,
cover, closed doors and other solids as obstacles, and BFS-traces from the zone labels. It reports
each anchor that landed in another component with the nearest blocker and coordinates, so
`wall at (-2.0, 14.0); carve a 1.0–1.6 m opening` names the fix. `groom {from:"spawn_t",
to:"courtyard"}` tests one edge. An elevated anchor (catwalk) needs a labelled `ramp`/`stair`
from the ground. Optional `radius` (player clearance, default 0.3) and `cell` (grid size, default
0.25). `emit` runs this automatically and blocks a spawn scene with a `blocked` ground anchor.

**Material names are fixed:** `stone`, `glass`, `metal`, `window`, `accent`. Wood, paint, fabric,
plastic, brass, tile, cardboard, fur and every other name is rejected. For those, use
`material: "accent"` plus the hex `color`. `part` also auto-promotes to `accent` when no material is
given, or when `stone` carries a hex — so a bare `color` does render, and naming `accent` is how you
make that certain. `glass`, `metal` and `window` keep their surface and ignore `color`.

**Shape defaults — read this before a round tower.** `part` defaults to `box`. `cylinder` is a
round, straight shaft: `w` is the diameter, `d` defaults to `w`. `frustum` is a **tapered
polygon**, not a cylinder: `sides` defaults to `4` (a box), `8` is an octagon, `24` is nearly
round; `topWidth` is the **top face width**, not a taper fraction, and defaults to `w`. A
cylindrical tower is `cylinder`; a tapered tower is `frustum` with `topWidth < w` and
`sides: 24`. Never build a straight round tower with `frustum` and no `sides` — it becomes a
box.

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

Dress a figure with colours, never with garment parts: `skin` (head, neck, hands, uncovered
limbs), `top` (chest, shoulders, upper arms), `trousers` (pelvis (hips), thighs, knees, shins and the
pelvis underside (crotch) — there is no separate crotch part), `shoes` (feet), and
`sleeves: "short" | "long"`. One garment gets one hex on every part it covers; jeans are the same
`trousers` hex from the pelvis (hips) through both thighs, both knees and both shins, and no extra
solid is added. If the reference wears something this cannot express (a skirt or coat), build that
region with `part` and recolour it — do not lay a shell over the body.

`part` places free-form primitives for anything else:

| `shape`   | use it for                                                                   |
| --------- | ---------------------------------------------------------------------------- |
| `box`     | slabs, panels, feet, blocks                                                  |
| `cylinder` | round, **straight** shafts: cylindrical towers, columns, drums (`w` = diameter) |
| `capsule` | limbs, fingers, necks — anything that should not read as a cuboid            |
| `sphere`  | heads, joints, eyes                                                          |
| `cone`    | noses, spires, tapered tips                                                  |
| `frustum` | a **tapered polygon**: `topWidth` is the top width, `sides` 4/8/24 = box/octagon/round |
| `chamfered` | a box with cut corners: `chamfer` is the cut depth                      |
| `torus`   | a ring/pipe: `w` outer diameter, `h` tube diameter, `d` depth                |
| `icosahedron` | low-poly rock, bush, rubble: `w` diameter                              |
| `sign`    | a text panel: `w`/`h`/`d`, `text` (80 chars), `textColor`, `background`      |
| `wedge`   | a ramp: `high` names the tall side, `lift` raises the low edge               |
| `dome`    | a revolution: `profile` onion/bell/hemisphere/ogee/pointed                   |

`w` is required. `h` defaults to `w` for a sphere/icosahedron; `d` defaults to `w` for a sphere,
capsule, cone, cylinder, frustum or icosahedron, to `h` for a torus, and to `0.05` for a sign.
A box needs all three. Omit the dimensions the shape does not distinguish; never repeat a
diameter three times. **Minimum dimension is 0.02**; details below that are rejected. Use
0.05–0.1 for visible trim, sockets and frames. A `sign` is the only way to put readable text in a
scene: `{shape:"sign", w:2.5, h:0.8, d:0.05, text:"Asmon Gold", textColor:"#ffd27a",
background:"#111111"}`; a box will not contain text.

**Round shafts.** Use `cylinder` for a straight round tower and `frustum` only for a taper;
bands are short cylinders slightly wider than their shaft. If the reference is a cluster, read
each shaft's measured centre, diameter and height from the image — do not copy a fixed layout or
a fixed number of shafts. The reference and the brief decide the composition; `calculate` and the
returned extents keep it dimensionally honest.

**Sculta.** `sculta` models a part from a Sculta-Pipe script (`code`). Use it for what boxes
cannot do: a flange with bolt holes, a bevelled enclosure, a threaded bolt, a gear, a mug, a
lofted hull, an extruded profile. The script is **Z up** (`box(sx, sy, sz)`, `sz` is height);
the tool turns it Y up. Every named part becomes a `mesh` part: `<tag>` when there is one, else
`<tag>_<name>`. `_name` parts are local helpers and are not exported. Placement belongs to the
tool, not the script: the group's footprint centre lands on `x`/`z` and its bottom on `y`.
With `on`, omitted axes come from the host (its centre and its top). Without `on` it stands on
the ground. The lowest part takes `on`/`free` and the other parts are hosted on it. `material`/`color`
override the script's `mat(...)` colour, which otherwise renders as `accent`. A boolean that would
leave a broken solid is rejected with Sculta's own error; fix the script and resend it. One call
holds at most 20,000 triangles; lower `segs` or use `decimate(0.5)`.

```
name = expr | op | op           # one part per line; `|` chains ops; multi-line ok
box(sx,sy,sz) cyl(r,h,segs=32) cone(r0,r1,h) sphere(r) torus(R,r) pipe(ro,ri,h)
revolve([(r,z),...]) extrude2d([(x,y),...],z0,z1) loft([(z,[(x,y),...]),...]) gear(z,m=,h=,bore=) thread(r_minor,r_major,pitch,turns) text3d("T",height=,depth=)
add(b,at=) cut(b,at=[(x,y,z),...]) intersect(b) mirror(x) array(n,step) radial(n,r=)
shell(t,open_top=true) subsurf(levels=1) bevel(vertical|top_rim|bottom_rim|outer_rim|all, w)
move(x,y,z) rot(rx,ry,rz) scale(sx,sy,sz) on(base) mat(name,color=(r,g,b)) decimate(0.5)
inst(_proto, at=[(x,y,z),...], name="leg")   # repeated copies without booleans
```

Example: `{op:"sculta", tag:"flange", on:"plinth", code:"flange = box(2, 1.2, 0.3) | bevel(vertical, 0.1) | cut(cyl(0.3, 1)) | cut(cyl(0.08, 1), at=[(-0.75,-0.4,0),(0.75,0.4,0)])"}`.
The reply lists each part's placed span and size, then Sculta's report. The report's bboxes are in
the script's Z-up frame, and its `lint[...]` lines name parts that interpenetrate or float.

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
- `radial: N` (2-64) on a part with `on: "<round host>"` rings N copies evenly around it:
  the tool derives x, z, each copy's `rotY` and the radius (`host radius + d/2 - 0.01`),
  counting from `start` degrees (default 0). Tags become `<tag>_1..<tag>_N`. The host must be
  `cylinder`, `frustum`, `cone`, `dome` or `sphere`; on a box, use `mount` per side instead.
  Drop explicit x/z with `radial` — they are rejected. `at` and `align` still set the height.
- A named host must actually touch the part. If you pass a conflicting coordinate the call is
  rejected with both boxes, so drop that coordinate or drop `on`.

The renderer supplies the ground plane at the lowest part's y. Do not model a `ground` part.
Anything whose bottom is within 0.5 units of y = 0 is grounded and needs no host. Anything higher
must either be attached with `on` (it is part of that piece) or carry `free: true` (it is its own
element and touches nothing); otherwise `emit` refuses the scene. `free` parts never set the ground
plane: it sits under the lowest non-free part, or at y = 0 when every part is free. `curve` also
takes `free`.

**Attachment repair.** `on` derives the coordinates you omit. If an explicit `x`/`y`/`z` does not
touch the host, the tool retries the host-derived placement and returns `auto-placed on <host>`;
read the returned position. A raised floor slab is a host, not the renderer ground: put props on
`b_slab_1` (or at its top `y`), not at `y=0.45`. `unparented` errors name the nearest floor/wall
and the exact `y`/`on` to use; if the piece was never meant to touch anything, the fix is
`free: true`, not a host.

**Completion contract.** A scene does not exist until `emit` returns
`wrote N parts to <path>`. That line is the proof: report it and stop. Never tell the user a file
was written unless a tool returned that line, never report a path you produced yourself, and never
`ls`/`stat` the path afterwards — a second check cannot change a successful write.

`emit` refuses a scene with **unparented parts** — raised pieces that neither name a host nor carry
`free: true` — or with **hovering** free parts just above a surface. Its warnings also name
furniture that is **hanging** in a room (nothing under or beside it reaches the floor; a cutaway
has no ceiling to hang a pendant from), that **overhangs** the floor it stands on, and two
different objects that **intersect**. The `building` reply gives each floor's top `y`, the slab
to use as `on`, and the room's interior x/z range: keep footprints inside it. `view` prints a compact state summary (parts by kind,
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
- A `door` only attaches to a part that starts on the ground. It is a closed leaf; it does not
  create an opening. For a passage, `carve` the wall (or leave a gap) and do not put a door
  leaf across it.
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

For the full shape/op catalogue, `rag query="scene3d shapes sign torus" collection="gamedev"`
returns the `scene3d-shapes` reference (all shapes, fields, materials, attachment and errors).

For a deathmatch map, arena or other playable level, read the level-design RAG first:
`rag query="deathmatch map layout scale cover catwalk" collection="gamedev"`. The floor is the
playable footprint + 1–2 m, not a giant apron; a catwalk is 3 m wide with rails and two ways
down; `validate` reports `floor-apron` when the slab runs far past the walls.

**An edge is a real opening.** `carve` a box wall (`width` 1.0–1.6, `height` 2.1, `bottom: 0`)
or split the wall into two segments with that gap. At a **catwalk** edge, set `bottom` to the
catwalk elevation, not 0; a floor-level hole does not connect a raised route. A continuous wall
across an edge blocks the map. A `door` part is a **closed leaf** and blocks the opening; do not use it on a gameplay
connection. Trace every spawn → mid → catwalk → courtyard → path edge in the aerial before
calling the level connected.

For a facade, cornice, arch, pilaster, balustrade or other ornament, read `skill://architecture`
first — it carries the 3D facade part grammar, complex-solid recipes and the projection dimensions.
Then build with `part`, using labels (`cornice`, `arch`, `balustrade`, …) so the part can be
edited on its own.

For human or animal figures, read `skill://anatomy` first — including the schematic images under
`skill://anatomy/assets/` — then build with `figure` or `part`. The hand is not five capsules:
read the thenar, hypothenar, interossei and pulp masses there. `massing` is for towers, not
bodies. Clothing is a colour on the body, not a garment-shaped solid; a clothed reference gets
no extra shells.

Materials are a fixed vocabulary: `stone` (pale masonry), `glass` (dark reflective), `metal` (bright steel), `window` (emissive), `accent` (uses `color`).

Do not describe the building in prose between calls. Place pieces, read the returned extents, place the next piece.
