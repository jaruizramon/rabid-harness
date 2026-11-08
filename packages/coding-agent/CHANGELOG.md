# Changelog

## [Unreleased]

### Added

- Added `scene3d`: builds a parametric 3D scene where the tool owns every derived dimension — `massing` for tapered stacks, `figure` for a whole human body from the 8-head canon, `windows`/`cornice`/`door`/`mast` for facade pieces, and `part` with `box`/`sphere`/`capsule`/`cone`/`frustum` attached by `mount`. Refuses to emit parts that are attached to nothing and writes a self-contained Three.js page.
- Added `scene3d` `building` (a whole house shell in one call) and `validate` (deterministic coherence checks: unparented parts, geometry below grade, a slab that hides the interior, a camera inside a solid); the emitter now frames the camera so it can never end up inside geometry.
- Added the `architecture` skill: home typologies, structural systems, real dimensions and code minimums, and the tool routing that turns "build a two-storey house" into the right calls without naming any tool.
- Added the `anatomy` skill: proportion tables in head units, phalanx ratios, face landmarks, a build order, a box-count check, and a Blender camera recipe.
