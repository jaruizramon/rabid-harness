# Changelog

## [Unreleased]

### Added

- Added `scene3d`: builds a parametric 3D scene where the tool owns every derived dimension — `massing` for tapered stacks, `figure` for a whole human body from the 8-head canon, `windows`/`cornice`/`door`/`mast` for facade pieces, and `part` with `box`/`sphere`/`capsule`/`cone`/`frustum` attached by `mount`. Refuses to emit parts that are attached to nothing and writes a self-contained Three.js page.
- `scene3d` slabs are now opening-aware: `building` splits each upper slab into up to four pieces around the stairwell, so a stair lands on a real hole instead of the underside of a solid floor. `validate` reports `stair-blocked` when a flight arrives under any solid, and `emit` refuses to write such a scene. `building` also rejects a `height` that contradicts its storeys, and every building op returns the next step so a scene cannot be reported as written before `emit`.
- Added `scene3d` `building` (a whole house shell in one call) and `validate` (deterministic coherence checks: unparented parts, geometry below grade, a slab that hides the interior, a camera inside a solid); the emitter now frames the camera so it can never end up inside geometry.
- Added the `architecture` skill: home typologies, structural systems, real dimensions and code minimums, and the tool routing that turns "build a two-storey house" into the right calls without naming any tool.
- Added the `anatomy` skill: proportion tables in head units, phalanx ratios, face landmarks, a build order, a box-count check, and a Blender camera recipe.
