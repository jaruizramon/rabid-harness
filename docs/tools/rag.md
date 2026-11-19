# rag

> Summon the local knowledge index for a topic — which collections cover it, which chunks matter, and the full text of one of them — before writing code that depends on exact names.

## Source

- Entry: `packages/coding-agent/src/tools/rag.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/rag.md`
- Registration: `packages/coding-agent/src/tools/index.ts` (`BUILTIN_TOOLS`), `tools/builtin-names.ts`, `tools/essential-tools.ts`.
- Corpus and CLI: `~/rag` (`index/rag.py`, `index/build.py`, FTS5 database `index/rag.sqlite`). Outside this repository; the tool shells out to it and is read-only.

## Inputs

| Field        | Required | Meaning                                                                                                  |
| ------------ | -------- | -------------------------------------------------------------------------------------------------------- |
| `query`      | one of   | Topic keywords. Without it the tool lists every collection and its chunk count.                          |
| `id`         | one of   | Open the full chunk with this id (ids come from a previous index call).                                  |
| `collection` | no       | `ui`, `rust`, `blender`, `architecture`, `anatomy`, `spatial`, `gamedev`, `diagrams`, `qa`, or `auto` (default: all of them). |
|              |          | `architecture` covers dimensions and the 3D facade/ornament part grammar (arches, cornices, balustrades, columns). |
|              |          | `anatomy` covers figure proportions, clothed-reference recolouring (no garment solids, one hex per garment), and the five-mass hand. |
|              |          | `diagrams` covers 2D graph/flow layout: chaining direction, layered ranks, edge routing, crossing minimisation and overlap QA. |
| `source`     | no       | Narrow to one source, e.g. `rust-base`, `rust-crates`, `ui-base`, `blender-manual`, `gamedev`.           |
| `kind`       | no       | `knowledge`, `doc`, `code` or `qa`; omit on the first query (a layout/design question is `knowledge`, not code). |
| `limit`      | no       | Index entries, 1–20 (default 10).                                                                        |

## Behaviour

### Index (`query`)

Returns a map, not a wall of text: the query, the hit count, per-collection counts, and each hit as `#id [collection/source/kind] title` plus one snippet line (FTS highlight markers stripped, whitespace collapsed). Ends with the two next moves — open a chunk by id, or narrow by collection/source.

Results come from the corpus search with its own ranking (`and`, then `or`, then `prefix` relaxation), so a query with too many keywords still returns the best rows and reports which relaxation was used.

### Chunk (`id`)

Returns the chunk header, url/licence, the text (up to 6,000 characters) and, for code chunks, the code in a fenced block (up to 3,000). A chunk with no text says so instead of returning an empty body.

### Collections (no `query`, no `id`)

Returns the total chunk count and every collection with its size — the discovery call when the topic's collection is unknown.

## Failure modes

- Missing `rag.py` reports the path and the build command (`~/rag/venv/bin/python ~/rag/index/build.py`); it never returns an empty index.
- A non-zero CLI exit or non-JSON output is reported with the CLI's stderr.
- No hits is a normal result: the text suggests plainer keywords or dropping the collection filter.

## Environment

| Variable           | Default               | Purpose                                    |
| ------------------ | --------------------- | ------------------------------------------ |
| `RABID_RAG_SCRIPT` | `~/rag/index/rag.py`  | CLI entry point (tests point this at a fake). |
| `RABID_RAG_PYTHON` | `python3`             | Interpreter that runs the CLI.             |
| `RABID_RAG_DB`     | CLI default           | Alternate index database, passed as `--db`. |

## Details payload

`{ mode: "index" | "chunk" | "collections", total, collections: Record<string, number>, hits: [{ id, collection, source, kind, title, snippet, score }] }` — the index text is for the model, the details are for callers that need ids.
