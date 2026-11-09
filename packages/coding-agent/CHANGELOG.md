# Changelog

## [Unreleased]

### Added

- `scene3d` `part` shape `dome`: a solid of revolution from a named profile (`onion`, `bell`, `hemisphere`, `ogee`, `pointed`), closed at the base and scaled to `w` × `h`. A bulbous dome is now real geometry instead of a frustum taper the model had to apologise for.
- `scene3d` `carve` punches a real rectangular opening through a box (`side`, `width`, `height`, `bottom`, optional `depth` for a blind niche): the host is replaced by the wall around the hole, and pieces above grade attach to the wall they touch. `slice` turns a box into a `wedge` ramp (`side`, `drop` or `angle`), and `curve` lays an arc of segments (`segments`, `radius`, `sweep`, `start`) for curved kerbs, roads and terraces.
- `scene3d` `city`: a whole street grid in one call (`blocks` or `blocksX`/`blocksZ` up to 24, `blockSize`, `streetWidth`, `parks`, `density`, `seed`); a large rectangular district raises the scene cap instead of failing the batch cap, so a 17x9 city is one call rather than hundreds of hand-placed parts. Lots are subdivided with alleys so one lot is one building; buildings get a storefront base, the style's setback tiers and a window grid on all four facades; cladding shifts from brick at the edge to glass in the core; the nearest non-park block becomes a landmark tower; parks are lawns with cross paths, trees and benches. Lots are planned against the part budget, so a large grid takes fewer lots per block instead of leaving pads bare.
- `scene3d` emits window grids as one `InstancedMesh` per tone, so thousands of panes cost two draw calls; the page's canvas follows the window, and a click enters a WASD walk camera (shift runs, Esc returns to orbit) beside the existing orbit controls.
- `scene3d` `validate` reports `duplicate` (identical parts at the same coordinates) and `overlap` (two masses in the same volume, or a mass standing in a generated park); `emit` drops exact duplicates and names them.
- Added `scene3d`: builds a parametric 3D scene where the tool owns every derived dimension — `massing` for tapered stacks, `figure` for a whole human body from the 8-head canon, `windows`/`cornice`/`door`/`mast` for facade pieces, and `part` with `box`/`sphere`/`capsule`/`cone`/`frustum` attached by `mount`. Refuses to emit parts that are attached to nothing and writes a self-contained Three.js page.
- `scene3d` slabs are now opening-aware: `building` splits each upper slab into up to four pieces around the stairwell, so a stair lands on a real hole instead of the underside of a solid floor. `validate` reports `stair-blocked` when a flight arrives under any solid, and `emit` refuses to write such a scene. `building` also rejects a `height` that contradicts its storeys, and every building op returns the next step so a scene cannot be reported as written before `emit`.
- Added `scene3d` `building` (a whole house shell in one call) and `validate` (deterministic coherence checks: unparented parts, geometry below grade, a slab that hides the interior, a camera inside a solid); the emitter now frames the camera so it can never end up inside geometry.
- Added the `architecture` skill: home typologies, structural systems, real dimensions and code minimums, and the tool routing that turns "build a two-storey house" into the right calls without naming any tool.
- Added the `anatomy` skill: proportion tables in head units, phalanx ratios, face landmarks, a build order, a box-count check, and a Blender camera recipe.

### Fixed

- The loop watchdog is result-aware: a repeated tool call only counts as a loop when its results are also unchanged. Re-emitting the same `emit` call after adding parts (`wrote 20 parts` → `22` → `27`) is progress, and it used to draw slaps every 30 s.
- A hard slap now requires an assistant turn since the soft one, so it can no longer arrive seconds later claiming the model ignored a corrective it never got to answer.
- The watchdog does not deliver a slap while the turn is streaming: a steer aborts the call in flight, which cancelled an in-progress `write`. The same corrective is delivered at the turn boundary.
- `scene3d`'s completion contract states that an `emit` reply of `wrote N parts to <path>` is the proof and forbids `ls`/`stat` afterwards: the local model looped on re-verifying a successful write until the loop guard fired.
- `scene3d` rejects an undeclared argument by name (`d_z` → "did you mean `z`?") and rejects a declared field the op does not read (`city` given `width`/`depth` now names `blocksX`/`blocksZ`). ArkType passed unknown keys through, so a batch with 153 `d_z` fields was accepted and every building landed at z=0 while the model believed the tool had rejected it.
- `scene3d` `view` is a compact state report — counts by kind, bounds, and the last emitted file — instead of one line per part; `view` with `tag` lists the matching parts. A 1,400-part scene no longer becomes the largest block in the next compaction summary.
- The SLM handoff drops `<system-interrupt>`/`<system-reminder>` blocks from the verbatim user-requirement section: a loop-guard correction used to be replayed as a standing order that outlived the behaviour it corrected.
- The handoff Done ledger replaces a restated item with the newer wording instead of keeping both (a rebuild no longer leaves "153 buildings" and "152 buildings" side by side) and is capped so it cannot crowd out the work it describes.
- The compaction resume point tells the successor to read stateful tool state (`scene3d`/`todo` `view`) and trust it over the summary where they disagree.
- `scene3d` colour values are parsed and emitted as `#rrggbb`: a `0x…` string used to be written into `THREE.Color` verbatim, which three.js renders as white after a console warning, so an entire palette was lost without an error. A non-hex colour is now a rejected call.
- `scene3d` massing accepts landmarks from 12 units wide and 40 tall, with the facade floor kept at 2.6 units so a narrow tower does not turn into a pinstripe.
- `scene3d` keeps explicit x/z when a part is attached, treats a slab within 0.5 units of the ground as grounded, defaults the depth of round shapes, accepts `tag`/`x`/`z`/`rotY` and batched `part` calls for multi-object scenes, and returns eye-level plus aerial screenshots from `emit` with `preview: true`
- The shared browser starts with snap-confined Chromium: its profile lives under the snap's writable `common` directory instead of the hidden broker runtime dir, and a failed launch logs Chromium's own stderr instead of only "check `rabid ps`"
- Python `browser.open` accepts the URL as its first positional argument, matching the JavaScript options shape
- Repeated tool-failure steering now names the rejected field or state for semantic errors; JSON-string wrapping is suggested only for JSON/parse errors
- The correction notice recognises "that … is still incoherent" and "still wrong"-style corrections, not only messages that begin with `no`/`still`
- A screenshot returned by a tool now carries the visual-grounding reminder, so "renders correctly" must be backed by an image that was actually inspected
