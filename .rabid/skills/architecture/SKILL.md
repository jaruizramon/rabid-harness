---
name: architecture
description: Use for any request about buildings or homes — "build me a house", "design a two-storey home", "make a floor plan", "model this building in 3D". Carries home typologies, structural systems, real dimensions and code minimums, plus the exact tool sequence (scene3d + calculate + validate) so the request needs no tool instructions from the user.
alwaysApply: false
---

# Architecture and construction

You already know what a house looks like. What you do not reliably know is **dimensions**, and
you cannot be trusted to keep sixty coordinates consistent. So: take the shape from your prior,
take every number from the tables below, and let the tools own the geometry.

## Tool routing — do this without being asked

The user will say "build a two-storey house". They will not say "use scene3d and calculate".
Do it anyway:

| step | tool | why |
|---|---|---|
| 1 | `calculate` | only numbers the tool does not derive itself: room counts, wall runs, a door offset. `building` already owns storey heights, stair rise/run and window pitch. |
| 2 | `scene3d` `building` | one call: foundation, slabs, walls, partitions, doors, windows, stair |
| 3 | `scene3d` `part` with `mount` | furniture and fittings only, attached to a parent so nothing floats |
| 4 | `scene3d` `validate` | catches the contradictions: unparented parts, geometry below grade, a slab that hides the interior, a camera inside a wall |
| 5 | fix, re-`validate` | one problem code at a time. `emit` runs the same checks and refuses a blocked stair or a degenerate part |
| 6 | `scene3d` `emit` | writes the self-contained page; the emitter owns camera, ground and lighting and reports the validation result |

For a human figure use `scene3d` `figure` and `skill://anatomy` instead — never fifty hand-placed
limbs.

**Do not hand-write a coordinate you have not computed.** If you find yourself typing
`w: 3.25`, that number should have come from `calculate`.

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
