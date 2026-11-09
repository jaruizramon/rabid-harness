# rag — summon the local knowledge index

A local, offline FTS5 index (`~/rag`, ~3.2M chunks) of curated recipes plus reference
material. Collections: `ui`, `rust`, `blender`, `architecture`, `spatial`, `gamedev`, `qa`.

Use it **before** writing code where the exact names matter — Rust crates and feature flags,
interface patterns and tokens, Blender bpy calls, architecture dimensions. It costs one call
and replaces a guess that fails a build or a screenshot review.

## Index, then open one chunk

- `rag query="tokio runtime features"` → which collections cover the topic, the hit
  count, and each hit's `#id`, title, source and a one-line snippet. This is the map.
- `rag query="sqf" collection="rust-crates" source="rust-crates"` → narrow when the map is
  noisy.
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
- Use the returned names exactly: feature names, CSS tokens, bpy operators, dimensions.
  Never paraphrase a flag or an API from memory.
- If the index has nothing, say so in one line and continue from the project's own code.
- Read-only and offline: it never writes, and a missing index is reported with the build
  command rather than a silent empty result.
