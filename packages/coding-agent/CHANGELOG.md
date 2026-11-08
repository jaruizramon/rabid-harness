# Changelog

## [Unreleased]

### Added

- Added `scene3d`: builds a parametric 3D scene where the tool owns every derived dimension — `massing` for tapered stacks, `figure` for a whole human body from the 8-head canon, `windows`/`cornice`/`door`/`mast` for facade pieces, and `part` with `box`/`sphere`/`capsule`/`cone`/`frustum` attached by `mount`. Refuses to emit parts that are attached to nothing and writes a self-contained Three.js page.
- Added the `anatomy` skill: proportion tables in head units, phalanx ratios, face landmarks, a build order, a box-count check, and a Blender camera recipe.
