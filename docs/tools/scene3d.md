# scene3d

> Build a Three.js scene one piece at a time: parametric building/city/figure generators, raw parts, carving and ramps, then emit a self-contained HTML page with previews.

## Source

- Entry: `packages/coding-agent/src/tools/scene3d.ts` (style grammar in `scene3d-styles.ts`, Sculta bridge and GLB reader in `scene3d-sculta.ts`)
- Sculta binary: `utils/tools-manager.ts` entry `sculta`, pinned to release v0.4.6 of `wrong-nebula/sculta`.
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/scene3d.md`
- Registration: `packages/coding-agent/src/tools/index.ts` (`BUILTIN_TOOLS`), `tools/builtin-names.ts`.
- Emitted page: one HTML file, `three.min.js` from the same directory or a CDN, orbit + WASD walk camera, instanced window grids.

## Ops

| Op         | Purpose                                                                                     |
| ---------- | ------------------------------------------------------------------------------------------- |
| `city`     | Whole street grid in one call: streets, pads, lots, landmark tower, parks, furniture.        |
| `massing`  | Tower from a style (setbacks, crown, mast, windows), 12–600 wide, 40–5000 tall.              |
| `building` | House/structure shell with floors, walls, partitions, stairs, windows, roof; `cutaway` opens it; `partitions` defaults false when cutaway, true when closed. |
| `figure`   | Human body from the 8-head canon; `skin`/`top`/`trousers`/`shoes`/`sleeves` recolour body parts without adding garment geometry. |
| `part`     | Literal pieces: `{tag, label, shape, w, h, d, x, y, z, material, color, on, ...}`.            |
| `sculta`   | Model with a Sculta-Pipe script: `tag`, `code`, `x`/`y`/`z`, `on`, `free`, `material`, `color`, `label`. Each exported node becomes a `mesh` part. |
| `windows`  | Replace a part's facade grid: `on`, `rows`, `cols`.                                          |
| `cornice`  | Cornice band on a part: `on`, `height`, `overhang`, `material`.                              |
| `door`     | Door leaf on a wall: `on`, `width`, `height`, `color`.                                       |
| `mast`     | Antenna on a roof: `on`, `height`, `width`, `material`.                                      |
| `carve`    | Punch a real opening through a box: `on`, `side`, `width`, `height`, `bottom`, `depth` (niche). |
| `slice`    | Turn a box into a wedge ramp: `on`, `side`, `drop` or `angle`.                               |
| `curve`    | Arc of segments: `segments`, `radius`, `sweep`, `start`, `h`, `d`.                           |
| `view`     | Compact state report (counts, label counts, bounds, last emit); `tag` or `label` lists matching parts. |
| `validate` | Structural problems: unparented, hovering, hanging, overhang, intersect, degenerate, occluder, sliver, coplanar, duplicate, overlap, slender, floor-apron. |
| `groom`    | Navigation pass: grid the labelled floor, BFS from `spawn`/`mid`/`catwalk`/`courtyard`/`path`, report blocked anchors and the nearest blocker; `from`/`to` test one edge, `radius` clearance, `cell` grid size. |
| `reset`    | Clear the scratchpad (scene part cap returns to 600).                                        |
| `emit`     | Write the HTML page: `path`, `preview` (renders eye + aerial screenshots); `L` toggles labels. |

## Geometry

| Shape      | Fields                                                                 |
| ---------- | ---------------------------------------------------------------------- |
| `box`      | `w h d`                                                                |
| `cylinder` | round, straight shaft; `w` is the diameter, `d` defaults to `w`         |
| `cone`     | `w h d`, `sides`                                                       |
| `frustum`  | tapered polygon: `w h d`, `topWidth` (top width), `sides` (4 box, 8 octagon, 24 round) |
| `chamfered` | `w h d`, `chamfer` (corner cut depth)                                 |
| `torus`    | `w` outer diameter, `h` tube diameter, `d` depth                        |
| `icosahedron` | `w` diameter; `h`/`d` default to `w`                                |
| `sign`     | `w h d`, `text` (80 chars), `textColor`, `background`                   |
| `sphere`   | `w h d`                                                                |
| `capsule`  | `w h d`                                                                |
| `wedge`    | ramp: `high` (tall side), `lift` (low-edge height)                     |
| `dome`     | lathe: `profile` = `onion`/`bell`/`hemisphere`/`ogee`/`pointed`        |

A cylindrical tower is `cylinder`, not `frustum`. `frustum` is a tapered polygon and defaults
to 4 sides; use `sides: 24` for a round taper. `topWidth` is the top width, not a taper fraction.
The minimum dimension is `0.02`; details below that are rejected, and 0.05–0.1 is the practical
range for trim, sockets and frames. `sign` is the only text-bearing shape. A torus needs
`w > h + 0.02`.

Placement is `x` (centre), `y` (bottom face), `z` (centre); size is `w`/`h`/`d`; rotation is
`rotX`/`rotY`/`rotZ` in degrees and applies to every shape, including `capsule`, `cylinder`,
`cone` and `frustum`. Materials: `stone`, `glass`, `metal`, `window`, `accent` (`accent` takes
`color` as `#rrggbb`; `0x…` is normalised, anything else is rejected). A `part` with no material, or
`stone` with a hex, is auto-promoted to `accent`; `glass`, `metal` and `window` ignore `color`.
Attachment is `on: "<tag>"` (the part is placed against that host), `mount`, `align`. If explicit
coordinates miss the host, the tool retries the host-derived placement and reports `auto-placed`.
`radial: N` (2-64) with `on` rings N copies evenly around a round host (`cylinder`, `frustum`,
`cone`, `dome`, `sphere`), deriving x, z, the radius (`host radius + d/2 - 0.01`) and each copy's
`rotY` from `start`; tags become `<tag>_1..<tag>_N`. Explicit x/z is rejected with `radial`.
`emit` warns when a path previously held a different part count; use one path per scene and `reset`
between scenes.

## Sculta

`sculta` runs `code` through [Sculta](https://github.com/wrong-nebula/sculta) (GPL-3.0-or-later),
a headless B-rep/CSG modeller. It covers booleans, bevels, shells, threads, lofts, gears and text
that the shapes above cannot express. Sculta runs as a separate program and is never linked:
`ensureTool("sculta")` uses `sculta` from the tools dir or `PATH`, and otherwise downloads the
pinned v0.4.6 static musl release. That release still names its assets and binary `forma`, from
before the project was renamed, and it ships only Linux x86_64/aarch64 builds. On other platforms,
put a `sculta` binary built with `cargo build --release` on `PATH`.

The tool runs `sculta eval --critique --scene --out <tmp>.glb -` with the script on stdin and a
60 s timeout. A non-zero exit, such as a syntax error or a strict-mode invariant rollback, rejects
the call with Sculta's stderr. The GLB reader (`parseScultaGlb`) walks the scene's node tree. It
bakes each node's world transform (matrix or TRS through groups, instances and deduplicated
meshes; inverse-transpose normals; reversed winding under a mirroring transform), and it returns
one mesh per mesh-bearing node. glTF is Y up, so Sculta's Z-up script frame arrives as scene3d's
frame, with script `+y` mapped to scene `-z`. The reader accepts only what Sculta writes: one
embedded buffer, float `VEC3` attributes, unsigned indices and triangle lists.

| Rule      | Behaviour                                                                                             |
| --------- | ----------------------------------------------------------------------------------------------------- |
| Tags      | one node → `<tag>`; several → `<tag>_<node name>` (`_name` script parts are local and not exported)   |
| Placement | the group's footprint centre goes to `x`/`z` (default: the host centre, else 0) and its bottom to `y` (default: the host top, else 0) |
| Hosting   | the lowest part takes `on`/`free` and must touch the host; every other part has `host` = that part  |
| Material  | `material`/`color` override; otherwise the node's glTF base colour (to sRGB) as `accent`, else `stone` |
| Budget    | 20,000 triangles per call (`MAX_SCULTA_TRIANGLES`); the scene part cap still applies                  |

A `mesh` part stores `mesh: {positions, normals, indices}`: flat arrays relative to its base centre
(`x`, `y`, `z`), with positions rounded to 4 decimals and normals to 3. `w`/`h`/`d` are the mesh
bounds, so every bounds-based check (`validate`, `hanging`, `intersect`, groom, camera framing)
treats it like a box of that size. The one exception is `coplanar`: bounds are not faces, so
meshes are skipped and Sculta's own `--critique` lint, printed in the reply, reports contact. The
page draws a `mesh` part as a `BufferGeometry` placed at its base centre, and `rabid-scene3d`
(`Shape::Mesh`, `MeshPayload`) builds the same mesh for the native view. `carve` and `slice`
refuse mesh hosts, as they refuse any non-box host.

## Separate elements

A scene is a set of elements, not one connected solid. `on` means "physically part of that piece";
it is not required for anything else. A piece is exactly one of:

| Piece                                   | Needs                                                      |
| --------------------------------------- | ---------------------------------------------------------- |
| rests on the ground (`y <= 0.5`)        | nothing                                                    |
| carried by another piece                | `on: "<tag>"`                                              |
| carried by nothing (hovering, flying)   | `free: true`                                               |

`free` is accepted by `part` (single and per batch entry) and `curve`. `free` plus `on` is rejected.
Free parts are skipped by the `unparented` check, and parts hosted on a free part do not count as
ground for `no-ground`. The page's ground plane stays under the lowest part, except in a scene made
only of free parts, where it sits at `y = 0` instead of flush under the lowest hovering piece.
`carve` pieces inherit `free` from their host. `view` marks free parts and counts them. The
`unparented` error and the `emit` refusal both name `free: true` as one of the fixes.

`free` does not excuse a near miss. A free, unrotated part whose bottom is more than 0.05 and at
most 0.5 above a surface it overlaps — and that is not held inside or beside a solid reaching
below its bottom — is `hovering`: the `part` call is rejected and its batch rolled back, and `emit`
refuses the scene, each with `on:"<surface>"` and the surface top `y`.

Room checks (`emit` warnings, `validate` problems), active when the scene has a floor or slab:

| Code        | Meaning                                                                                       |
| ----------- | --------------------------------------------------------------------------------------------- |
| `hanging`   | Above a floor, and no chain of contact or `on` links it to a part within 0.5 of y = 0; names the lowest part of each floating group. |
| `overhang`  | Stands on a floor (bottom within 1 of its top) and runs more than 0.05 past that floor's edge; one line per object. |
| `intersect` | Two objects (different first tag word, neither hosting the other, neither inside the other) overlap by more than 0.03 on every axis and 5% of the smaller volume. |

`building` replies with each storey's floor top `y` and the slab (or slab pieces around the
stairwell) to name in `on`, plus the room's interior x/z range from the inner wall faces; open
cutaway sides use the floor edge. A cutaway keeps parapets only over the north and west walls.

## Figures

`figure` takes `height`, `build`, `fingers`, `face`, and clothing colours: `skin` (head, neck,
hands, uncovered limbs), `top` (chest, shoulders, upper arms), `trousers` (pelvis (hips), thighs,
knees, shins and the pelvis underside (crotch); there is no separate crotch part), `shoes` (feet),
and `sleeves: "short" | "long"`. A colour tints the part that already exists; no garment part is
emitted. A dressed figure with no explicit `skin` gets a skin tone. Use `part` for a pose or a loose
garment the generator cannot express, and recolour the covered volumes rather than adding a shell.
For proportions, the hand masses, clothing-as-colour rules and the schematic images, read
`skill://anatomy` first — its assets are under `skill://anatomy/assets/`.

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

`emit` writes the page and, with `preview: true`, returns two screenshots (three-quarter and
aerial) rendered in headless Chromium. It also runs `groom`; a spawn scene with a blocked ground
anchor is refused before writing.

## Navigation groom

`groom` is the final navigation check for a playable level. It labels nothing itself: it reads the
existing `floor`, `wall`, `spawn`, `mid`, `catwalk`, `courtyard`, `path`, `ramp` and `stair`
labels/tags, builds a clearance grid over the floor, marks walls/cover/closed doors as obstacles,
and BFS-traces from the zone anchors. Blocked anchors are reported with the nearest wall/door tag
and coordinates, e.g. `blocked: mid [mid] is in another component — wall_mid at (-2.0, 14.0);
carve a 1.0–1.6 m opening`. An elevated anchor also needs a labelled ramp/stair from the ground.

Use `groom {from:"spawn_t", to:"courtyard"}` to test a single edge. `emit` runs the full groom and
refuses to write a scene with a `spawn` anchor and a blocked ground path; other scenes get the
report as a warning. Both use the fitted overview distance, so a tall tower is
never cropped and an aerial is not a speck. The reply `wrote N parts to <path>` is the proof that the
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
