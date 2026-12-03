# rag — summon the local knowledge index

A local, offline FTS5 index (`~/rag`, ~3.2M chunks) of curated recipes plus reference
material. Collections: `ui`, `rust`, `blender`, `architecture`, `anatomy`, `spatial`, `gamedev`, `diagrams`, `oldweb`, `qa`.

Use it **before** writing code where the exact names matter — Rust crates and feature flags,
interface patterns and tokens, Blender bpy calls, architecture dimensions and facade/ornament geometry,
figure proportions and the clothing/hand contract. It costs one call
and replaces a guess that fails a build or a screenshot review.

## Index, then open one chunk

- `rag query="tokio runtime features"` → which collections cover the topic, the hit
  count, and each hit's `#id`, title, source and a one-line snippet. This is the map.
- `rag query="sqf" collection="rust-crates" source="rust-crates"` → narrow when the map is
  noisy.
- `rag query="facade cornice arch balustrade" collection="architecture"` → the 3D part grammar
  and complex-solid recipes.
- `rag query="deathmatch map layout catwalk courtyard" collection="gamedev"` → the level-design
  base: graph, scale, sightlines, cover, build order. Omit `kind`; it is `knowledge`.
- `rag query="jeans crotch hand thenar" collection="anatomy"` → the anatomy base: clothed-reference
  recolouring, the five hand masses, phalanx ratios and hand build order.
- `rag query="scene3d shapes sign torus icosahedron" collection="gamedev"` → the scene3d shape
  catalogue: every shape, field, material, attachment rule and common failure.
- `rag query="diagram chaining edge overlap orthogonal routing" collection="diagrams"` → 2D
  diagram layout: layered chaining, port/edge routing, crossing minimisation, overlap QA.
- `rag query="old web fixed width sidebar bevel button 1998" collection="oldweb"` → Web 1.0
  shells, bevel components and the stable-sizing rules that stop flex/grid text jitter.
  Also: `rag query="flexbox sidebar resizes when child text changes" collection="oldweb"`.
- `rag id=3229680` → the full text (and code) of one chunk from the index.
- `rag` with no query → every collection and its chunk count.

Example index line:

```
1. #3229680 [rust/rust-base/knowledge] Rust crate setup: cargo, editions, features
   tokio = { version = "1", features = ["rt-multi-thread", "macros"] }
```

## Rules

- Read the index first; open at most two or three chunks for one topic. The index is cheap,
  the full chunk is not.
- **Do not pass `kind` on the first query.** A layout/design question is `knowledge`; filtering
  to `code` returns Godot/Unity samples instead of the layout. Add `kind` only after the index
  shows the collection is code-heavy.
- Use the returned names exactly: feature names, CSS tokens, bpy operators, dimensions.
  Never paraphrase a flag or an API from memory.
- If the index has nothing, say so in one line and continue from the project's own code.
- Read-only and offline: it never writes, and a missing index is reported with the build
  command rather than a silent empty result.
