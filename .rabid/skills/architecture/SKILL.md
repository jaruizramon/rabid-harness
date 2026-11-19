---
name: architecture
description: Use for any request about buildings or homes — "build me a house", "design a two-storey home", "make a floor plan", "model this building in 3D", "add a cornice, pilasters, arches or facade ornament". Carries home typologies, structural systems, real dimensions and code minimums, a 3D facade part grammar and complex-solid recipes, plus the exact tool sequence (scene3d + calculate + validate).
alwaysApply: false
---

# Architecture and construction

You already know what a house looks like. What you do not reliably know is **dimensions**, and
you cannot be trusted to keep sixty coordinates consistent. So: take the shape from your prior,
take every number from the tables below, and let the tools own the geometry.

## What the tool already guarantees

Do not re-derive any of this, and do not put it in your prompt to the user:

- floor levels from `storeys × storeyHeight`; a contradicting `height` is rejected
- stair rise, run (auto-fitted to the footprint) and the stairwell cut in every upper slab
- wall thickness, window sill and head, window pitch from `windowSpacing`
- camera framing outside the geometry, ground plane at the lowest part
- `validate` on every `emit`: unparented parts, geometry below grade, an occluder that hides the
  interior, a camera inside a solid, a stair arriving under a solid

## What you decide

| decision | how |
|---|---|
| typology | the table below — it sets storeys, footprint and roof |
| footprint and storey count | from the brief; a townhouse is narrow and tall, a ranch wide and low |
| which walls survive a cutaway | keep two adjacent walls; the front-right pair goes |
| room programme | default partitions are two cross walls; add `part` walls for a specific layout |
| overrides | `wallThickness` (masonry 0.25), `storeyHeight` (commercial 3.6), `windowSpacing` |

## Home typologies

| type | massing | notes |
|---|---|---|
| single-family detached | 1–2 storeys, gable or hip roof | the default; yard on all sides |
| townhouse / rowhouse | 3–4 storeys, shared party walls, flat front | narrow frontage 4.5–6 m, stair against the party wall |
| apartment / condo | stacked units, shared circulation | corridor 1.5–1.8 m, unit depth 8–12 m |
| ranch / bungalow | 1 storey on a wide footprint | long low massing, low-pitch roof |
| cape cod | 1.5 storeys, steep gable | dormers, rooms in the roof |
| colonial | 2 storeys, symmetric, side-gable | centre hall, paired windows |
| craftsman | 1.5–2 storeys, low gable, deep eaves | exposed rafter tails, porch |
| mid-century modern | flat or shed roofs, post-and-beam | glazing walls, no ornament |
| tiny home | < 37 m² | every wall is storage; one wet core |

## Structural systems

- **Platform frame** — the norm: 2×6 studs at 400/600 mm o.c., a top and bottom plate per storey,
  floor joists on a rim board, sheathing 1.2 × 2.4 m panels. Model walls as 0.14 m thick solids.
- **Balloon frame** — older; studs run two storeys. Same visual, no floor-band break.
- **Post-and-beam / timber frame** — 150–200 mm posts on a grid, exposed beams. Model the posts,
  not continuous walls.
- **Masonry / ICF** — 0.2–0.3 m walls, deep window reveals, floor slabs spanning between.
- **Steel / CLT** — thin slabs relative to bays; slab thickness 0.15–0.3 m.

## Dimensions that decide whether it reads as a building

| element | metric | imperial |
|---|---|---|
| storey height, floor to floor | 2.7–3.0 m | 9–10 ft |
| ceiling clear height | 2.4–2.7 m | 8–9 ft |
| interior wall | 0.12 m | 4½ in |
| exterior wall | 0.14 m (frame), 0.25 m (masonry) | 6 in / 10 in |
| door | 0.81 × 2.03 m | 32 × 80 in |
| corridor | ≥ 0.91 m wide | 36 in |
| stair rise / run / width | 0.18 / 0.28 / 0.91 m | 7 × 11 × 36 in |
| stair headroom | 2.03 m | 80 in |
| guard / handrail height | 1.07 / 0.86–0.91 m | 42 / 34–36 in |
| kitchen counter | 0.91 m high, 0.6 m deep | 36 × 24 in |
| kitchen work triangle | ≤ 8.2 m total | 27 ft |
| bed (double / queen / king) | 1.37 / 1.52 / 1.93 m wide | 54 / 60 / 76 in |
| bathtub | 1.52 × 0.76 m | 60 × 30 in |
| toilet clearance | 0.76 m wide, 1.22 m deep | 30 × 48 in |
| window sill / head | 0.9 / 2.1 m | 36 / 84 in |
| foundations above grade | 0.15–0.3 m | 6–12 in |
| egress window | ≥ 0.56 m², 0.51 m min side, sill ≤ 1.12 m | 5.7 ft², 20 in, 44 in |

## Read the part grammar first

Two schematics ship with this skill. Open them before placing ornament:

| image | read it for |
|---|---|
| `skill://architecture/assets/facade-grammar.png` | the vertical order — plinth, base, shaft, capital, entablature, cornice, pediment, balustrade — and how far each part projects |
| `skill://architecture/assets/arch-types.png` | semicircular, segmental and pointed arches, voussoirs and keystone, pediment slopes, baluster spacing |

The schematics are examples of construction and projection, not a style to copy. A facade is a
**stack of parts**, not one wall with decoration applied. Say which part you are
placing and what it sits on before you place it.

## Measure the reference before modelling

The tables and recipes below are a **vocabulary and a sanity range**, not a style spec. The
reference decides the silhouette and the feature list; `calculate` derives the dimensions and
`scene3d` tests the massing. When a recipe conflicts with the reference, the reference wins.

Width is the measurement most often missed. Height is easy to read; width is not. Before placing
a tower:

1. Identify the **silhouette** in the elevation: podium/base width `Wb`, shaft width `Ws`, crown
   width `Wc`, total height `H`.
2. Count the **bays** across the shaft and the **floors** from ground to parapet.
3. Measure the ratios in the image — pixels are fine: `H/Ws`, `Wb/Ws`, `Wc/Ws`, `bay/Ws`.
4. Set the scale from the brief: `H`, or `floors × storey` (3.0–4.5 m). Then use `calculate`:
   `Ws = H / (H/Ws)`, `bay = Ws / bays`, `storey = H / floors`.
5. Check the result against the reference and the table; if the render is a needle, the width is
   wrong, not the height.

| building form | `H/W` of the widest shaft | note |
|---|---|---|
| house / low-rise | 0.5–1.5 | width usually exceeds height |
| mid-rise office | 1–3 | a wide floor plate |
| office tower | 2–6 | the common tower range |
| Art Deco tower | 3–8 | setbacks and a heavy base |
| slender tower | 8–12 | verify against the reference |
| super-slender | 12–24 | rare; needs a core/crown and a deliberate reason |

These are checks, not targets. A super-slender tower is real; a 1:15 block with no podium and no
structural reason is a modelling error. The reference is authoritative.

Example method, not a template: a reference tower is `H = 120 m`, the shaft is 7 bays across,
`H/W = 4`, the podium is 1.8× the shaft and the crown 0.7×. `calculate` it: `aspect = H / W`,
solveFor `W`, values `{H: 120, aspect: 4}` → `30`; then `bay = W / bays` → `4.3`, `storey =
H / floors` → `4` at 30 floors. Podium 54 m, crown 21 m. Feed those numbers to `massing`/`part`; a
12 m base for a 120 m tower is a width error.

A tower is usually **podium + shaft + crown**, not one narrow extrusion. Model the podium and wings
at their own width first; the shaft sits on them. If the reference has a wide base and side wings,
the tower only looks thin when those volumes are missing.

## 3D part grammar

Author every facade or decor part in a canonical box:

- origin at the **bottom-centre**, **+Y up**, **+Z out of the facade**;
- `w` = width along the facade, `h` = height, `d` = projection/depth;
- attach with `on` + `mount: "front"`; use explicit x/y/z only for a part that is not on a wall;
- one part = one `label` (`plinth`, `base`, `shaft`, `capital`, `entablature`, `cornice`,
  `pediment`, `window`, `frame`, `arch`, `keystone`, `balustrade`, `quoin`, `bracket`, `finial`).

Ornament overlaps its wall by `0.02–0.05 m`; it projects, it never floats. `validate` must show no
`overlap` between unrelated parts and no `coplanar` faces. A part that only decorates a face is a
thin solid with depth, not a zero-thickness panel.

An **opening** is a void, not a decoration: carve the wall (or split it into segments) before
placing a door leaf, window or frame. A door leaf on a solid wall blocks the passage; a frame on a
solid wall is a picture of a window.

## Facade elements

The catalogue is a **menu, not a checklist**. Build the parts the reference shows; the sizes are
starting ranges, not a specification. If the reference has no pediment, do not add one because it
is in the table.

| element | typical size (m) | scene3d recipe |
|---|---|---|
| plinth / base | bay × 0.6–1.2 h × 0.2–0.4 proud | `box` or `frustum`, chamfered; sits on the ground |
| wall / pier | bay × storey × 0.14–0.30 | `box`; rusticate with alternating bands, not a shell |
| pilaster | 0.4–0.8 w × shaft h × 0.2–0.4 proud | `box` + base + capital; one per bay |
| column | Ø0.4–1.2 × 6–10 Ø | `cylinder` shaft, base and capital boxes; entasis = `frustum` with `topWidth ≈ 0.9 w` |
| capital | 1.2–1.5 Ø × 0.3–0.6 h | stacked `cylinder`/`box`; abacus is a wider box |
| entablature | bay × 0.6–1.2 h × 0.3–0.6 proud | architrave box + frieze box + cornice |
| cornice | bay+ × 0.15–0.5 h × 0.3–1.2 overhang | stepped `box`/`frustum`; `cornice` op; overhang ≤ 40% of host width and ≤ 1.2 m |
| string course / band | bay × 0.1–0.25 h × 0.05–0.15 proud | `box` at each floor line |
| quoin | 0.4–0.8 × 0.3–0.6, alternating | boxes alternating long/short at a corner |
| window surround | window + 0.2 × window + 0.2 × 0.1–0.2 proud | four boxes: jambs, head, sill; never a pane over the glass |
| mullion / transom | 0.05–0.10 × window span | thin boxes or cylinders; batch them |
| arch | span × rise × 0.2–0.6 deep | rotated voussoir boxes (below); rise = span/2 for a semicircle |
| keystone | 0.3–0.5 × 0.5–0.8 | `wedge`/`frustum` at the crown |
| pediment | span × 0.2–0.3 span rise × 0.3–0.6 deep | two rotated slope boxes + a base cornice; tympanum recess |
| balustrade | bay × 0.9–1.1 h × 0.2 | bottom and top rails + repeated balusters (cylinders/frustums) |
| bracket / corbel | 0.2–0.4 × 0.3–0.6 × 0.3–0.6 | `wedge`/`frustum` under a cornice or balcony |
| balcony | bay × 0.9–1.1 h × 1.2–2.0 deep | slab + balustrade; a door opens onto it |
| bay / oriel | 1.5–3.0 × storey × 0.6–1.2 | `frustum`/box + window grid; projects from the wall |
| niche | 0.6–1.2 × 1.5–2.5 × 0.3–0.6 | `carve` a blind niche; a statue is optional |
| dome | Ø3–15 × 0.5–1.0 Ø | drum `cylinder` + `dome` + lantern |
| spire | base 2–8 × 5–30 h | `cone`/`frustum` with 8–16 sides + finial |
| finial | 0.3–1.0 | sphere + cone |
| tracery | window span × h × 0.1 | thin boxes/cylinders; at LOD2 a few bars, not a mesh of lines |

## Complex solids

These are **construction options**. Use only the solids the reference shows; a model with every
ornament is not more accurate, it is noisier. Every piece above grade needs a host (`on: "<wall/slab/entablature>"`); the recipes below show
the geometry fields, not the attachment field. An arch in a freestanding gateway needs piers or
ground contact, or `validate` returns `unparented`.

**Semicircular arch.** Span `S`, spring height `y0`, wall face `z0`, arch thickness `t`, depth
`d`. Use an odd number of voussoirs (7 or 9), each a box rotated about Z:

```
R = S/2
for i in 0..n-1:
  θ = 180 × (i + 0.5) / n
  cx = R cos(θ)
  cy = y0 + R sin(θ)
  voussoir: shape=box, x=cx, y=cy - h/2, z=z0 + d/2,
            w=t, h=(πR/n) × 1.04, d=d, rotZ=θ, label="arch"
keystone: box/wedge at x=0, y=y0+R-0.3, z=z0+d/2, w=0.4, h=0.6, d=d
```

A segmental arch uses a radius larger than the span and a rise smaller than `S/2`; a pointed
arch is two arcs with centres inside the springing. At LOD1, a flat lintel plus a shallow arch
band is acceptable; at LOD2, build the voussoirs.

**Pediment.** Two sloped boxes meeting at a ridge, plus a base cornice:

```
α = atan(rise / (span/2))
slope length = hypot(span/2, rise)
left:  box w=slope length, h=0.18, d=depth, rotZ=+α, centre (-span/4, base+rise/2)
right: box w=slope length, h=0.18, d=depth, rotZ=-α, centre (+span/4, base+rise/2)
# scene3d y is the bottom face: y = centreY - h/2
```

The tympanum (the triangular field) is the recess between the slopes; do not fill it with a flat
triangle. A broken pediment is two slopes that stop short of the centre.

**Balustrade.** Bottom rail, top rail, repeated balusters:

```
bottom rail: box span × 0.12 × 0.20 at y0
top rail:    box span × 0.12 × 0.20 at y0 + 0.78
balusters:   cylinder w=0.08, h=0.66, y=y0+0.12, x spaced 0.18–0.24
```

A solid parapet is not a balustrade; if the reference has a solid wall, model a wall, not a row of
vases.

**Column and entablature.** Column height is 6–8 diameters (Doric), 8–9 (Ionic), 9–10
(Corinthian). Base `1.2D × 0.25D`, shaft `D × h`, capital `1.25D × 0.25D`, abacus
`1.35D × 0.12D`. The entablature is architrave `0.3–0.5D` + frieze `0.4–0.6D` + cornice
`0.2–0.4D`, each projecting a little more than the one below.

**Dome, drum, lantern.** Drum is a `cylinder` (Ø × 1–3 m), the dome is a `dome` profile
(`hemisphere`, `onion`, `ogee`), and a lantern is a small `cylinder` + `dome` + finial. A dome is
not a `frustum`; use the `dome` shape when the profile curves.

**Bay window / oriel.** A `frustum` or box projecting 0.6–1.2 m from the wall, with a window grid
on its front face. The opening behind it is a real `carve`; the bay is not a box pasted over glass.

## Facade composition and LOD

These are checks and common patterns, not a mandatory style. The reference may be a single
undecorated slab; then build a slab.

- **Tripartite elevation**: base (1–2 storeys, rusticated), shaft (3–6 storeys, pilasters or
  columns), top (entablature, cornice, attic, pediment). Rough ratio 1 : 3 : 0.5.
- **Bay module**: 3–6 m; repeat windows and pilasters on the module; corner bay gets quoins or a
  pier. Floor bands align with the slab.
- **Relief**: base projects most, shaft least, cornice most. A facade with no depth reads as a
  painted wall; a facade where every part projects reads as rubble.
- **LOD**: LOD0 massing + roof; LOD1 windows, floor bands, cornice; LOD2 pilasters, quoins,
  balustrade, brackets, tracery, keystones. Do not spend LOD2 parts on a building seen at 200 m.
- **Budget**: one ornament part per 0.5–1 m of facade at LOD2; batch repeated balusters, quoins
  and mullions. A single window surround is four boxes, not a shell.

## Part-level retrieval and editing

Use this as a way to organize the work, not a required sequence. This follows the part-level pattern of PartRAG (Li et al., 2026, arXiv:2602.17033): retrieve a
canonical part, place it in a shared frame, and edit only the target part. In this harness the
catalogue is the tables above, not a neural part database.

1. **Decompose** the facade into labelled parts before building: `base`, `shaft`, `capital`,
   `entablature`, `cornice`, `pediment`, `window`, `frame`, `arch`, `keystone`, `balustrade`,
   `quoin`, `bracket`, `finial`.
2. **Retrieve** the closest recipe by element, style and module; scale by the bay/floor dimension,
   not by eye.
3. **Place** in the canonical frame (bottom-centre, +Y, +Z out) and attach with `on`.
4. **Edit only the target**: `view label="cornice"` lists it; replace or delete those parts and
   leave the rest. Do not rebuild the whole facade for one capital.
5. **Re-validate**: no floating ornament, no `overlap` between unrelated parts, no coplanar faces,
   and the part count stays inside the scene budget.

## Circulation — semantics that require a path

A part is not just a volume; it implies movement. When you place one of these, the consequence
below is mandatory, not optional:

| semantic | what it implies | how the tool handles it |
|---|---|---|
| stair | a **stairwell opening** in the slab above, 2.03 m headroom, 0.91 m clear width, a landing at both ends | `building` cuts the hole. A hand-placed slab must be split; `validate` reports `stair-blocked` if a stair arrives under it |
| door | 0.76 m clear approach on both sides, nothing in the swing | place furniture outside that zone |
| corridor | 0.91 m clear for its full run | partitions must leave the gap — check the arithmetic, not the picture |
| change of level | a stair or a 1:12 ramp, never a bare step | model the flight, cut the slab |
| opening in an exterior wall | a header/lintel above it, otherwise the wall reads as a hole | add the lintel as a part on that wall |
| bedroom | an egress window: ≥ 0.56 m², 0.51 m minimum side, sill ≤ 1.12 m | put a window on an exterior wall |
| kitchen counter | 1.0 m clear in front for the work triangle | keep that strip free |

Rule of thumb: if a volume would stop a person, the model is wrong, not the person.

## Completion contract

The build is not finished when the geometry is right; it is finished when `emit` returns
`wrote N parts to <path>`. Until that line exists the file does not exist. Never report a path you
did not receive from a tool — a plausible-sounding "Done. /tmp/name.html" with no `emit` result is
a hallucination.

## Composition rules for a 3D model

A house modelled as a closed box renders as a box. Choose one deliberately:

- **Dollhouse / cutaway** — keep two adjacent exterior walls and remove the front-right corner.
  Then **omit the ceiling slab**, or `validate` returns `occluder` and the interior is invisible.
- **Section** — cut through on one plane and keep the cut face solid; show one storey per view.
- **Roof-off** — keep all walls, drop roof and ceiling; best for floor-plan reads.

Ground plane is always `y = 0`; foundations may dip below it only if you accept a `below-ground`
warning. The emitter frames the camera outside every part, so do not hand-place a camera.

## Workflow

1. Decide typology, storey count, footprint from the request.
2. `calculate` the dimension set: storey heights, wall thickness, room grid, stair rise/run, window
   pitch along each facade.
3. `building` for the shell — one call. Give it `storeys` and `storeyHeight`; do **not** pass a
   `height` that contradicts them (the tool rejects it). Do **not** use `massing` for a house: it builds a tapered
   tower at tower scale (width 20-600, height 100-5000) and will reject a 10 m footprint.
4. Attach fittings with `mount`: doors `front` at `at≈0.45`, windows `front` at `at≈0.55`,
   counters `top`, cabinets `bottom`.
5. `validate`; fix every problem code before emitting.
6. `emit`, then look at the render. If the interior is dark, the ceiling is still there.

## Failure modes

- **Closed box** — ceiling spans the footprint on a cutaway. `validate` → `occluder`.
- **Float** — a bed, counter or door placed with `y` instead of `mount`. `validate` → `unparented`.
- **Scale drift** — walls of 0.4 m, doors of 2.4 m. Recompute from the table.
- **Stair to a ceiling** — the slab above has no opening. `building` cuts it; if you place slabs by
  hand, split them, and check `validate` for `stair-blocked`.
- **Stair to nowhere** — always check `rise × count` equals the storey height before placing.
- **One-material building** — vary floor, wall, roof and glazing; a monochrome mass reads as a
  blockout, not a design.
- **Flat facade** — a single wall with windows and a door. Add the base/shaft/top relief: plinth,
  floor bands, pilasters, cornice, quoin; depth is what makes it read as a building.
- **Ornament as a decal** — a zero-thickness panel or a painted arch. Every ornament is a solid
  with `d` ≥ 0.1 m that overlaps the wall and projects.
- **Floating cornice/pediment** — placed by `y` with no host. Attach with `on` + `mount:"front"`;
  `validate` → `unparented`.
- **Painted arch** — a solid wall with a dark arch shape on it. Build voussoirs (or `carve` the
  opening) so the arch has depth and a keystone.
- **Ornament over budget** — hundreds of tiny tracery boxes on a distant facade. Use LOD1/LOD2 and
  batch repeated parts; tracery is a few bars, not a mesh of lines.
- **Part scale drift** — a 2 m cornice on a 3 m storey, a 0.2 m baluster. Check the table above;
  every ornament is sized from the bay or the storey, not from the picture.
