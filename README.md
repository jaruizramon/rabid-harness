# rabid-harness

A coding-agent harness built around one idea: **the tool owns the arithmetic, the model owns the
decision.**

Subagents, streaming multi-provider inference, a differential-rendering TUI, native Rust
primitives, and a tool surface where geometry, math and code rewrites are computed
deterministically instead of guessed.

> Heavily modified fork — see [CREDITS.md](./CREDITS.md).

---

## Features

### Agent runtime

- **Tool-calling loop** with streaming, parallel tool execution, and per-tool approval modes.
- **Subagents** (`task`): background children with their own context, schema-constrained output,
  worktree isolation, and live message passing through the agent hub.
- **Sessions**: persisted transcripts, resume, fork, checkpoint / `rewind`, and cross-session
  `history://` lookup.
- **Compaction**: token-aware summarisation with a handoff pipeline, configurable per model.
- **Plan mode and goal mode**: explicit task tracking (`todo`) plus long-running goal supervision.
- **Modes**: interactive TUI, print (`-p`), RPC, ACP, agent-hub collaboration, and `rabid web` — the whole harness in a phone-friendly browser UI ([docs/web.md](./docs/web.md)).

### Models

- **Multi-provider client** with streaming, tool calls, images, reasoning blocks and cache
  accounting.
- **Model catalog** with provider descriptors and a **KDL policy tree** — context windows,
  thinking ladders, modalities, pricing and wire quirks live in rules, never as `if (id.includes(...))`
  in TypeScript.
- **Model roles** (`default`, `smol`, `slow`, `tiny`) so cheap models handle cheap steps.
- **Local inference**: llama.cpp and vLLM backends are first-class providers, including the
  router preset flow used for on-box models.

### Tools

34 built-ins, grouped by what they guarantee:

| group | tools |
|---|---|
| read & search | `read`, `glob`, `grep`, `find`, `deps`, `github` |
| mutate | `edit`, `write`, `ast_edit`, `ast_grep`, `checkpoint`, `rewind` |
| run | `bash`, `eval` (persistent Python/JS kernels) |
| reason & verify | **`calculate`** (deterministic sweeps and equation solving), **`scene3d`**, `security_scan` |
| coordinate | `task`, `wait`, `todo`, `ask`, `context_notes`, `new_context` |
| knowledge | `web_search`, `retain`, `recall`, `reflect`, `learn`, `manage_skill`, `memory_edit` |
| IDE & debug | `lsp`, `debug`, `ida` |

**`scene3d`** is the harness's answer to "small models cannot do 3D": the tool owns the geometry.
`massing` builds tapered stacks with real stacking heights, `figure` builds a whole human body
from the 8-head canon, `windows`/`cornice`/`door`/`mast` size themselves from their host, and
`part` places `box`/`sphere`/`capsule`/`cone`/`frustum` primitives attached by `mount`
(`top`/`bottom`/`left`/`right`/`front`/`back`). It refuses to emit parts attached to nothing and
writes a self-contained Three.js page — so the model picks a build, not a coordinate.

### Knowledge and context

- **Skills** (`skill://name`): on-demand reference material, including images, loaded only when
  the model asks for them.
- **Rules**: scoped guidance injected by path and capability.
- **`rag://`**: a local SQLite code index with declaration-aligned chunks and FTS5 ranking —
  `find`, `symbol`, `chunk`, `outline`, `stats` — that re-verifies every hit against disk.
- **Memory backends**: session memory, pluggable external stores, and a compact-frame backend.
- **Context files**: `AGENTS.md`-style project instructions resolved per directory.

### Extensibility

- **MCP**: stdio and HTTP transports, runtime lifecycle management, and server/tool authoring.
- **Plugins and extensions** with a compatibility layer for legacy module specifiers.
- **Hooks**, **custom tools**, and **slash commands**, at both project and user scope.
- **Internal URL schemes**: `artifact://`, `agent://`, `history://`, `skill://`, `rag://`,
  `mcp://`, `issue://`, `pr://`, `local://`, `rabid://`.

### Interface

- **Differential-rendering TUI**: only changed lines are repainted, with streaming tool previews
  and a sanitisation layer (tabs, widths, path shortening) on every render path.
- **Themes**, keybindings, completion generation for bash/zsh/fish, and image attachments with
  automatic downscaling.

### Native core

12 Rust crates behind napi bindings: text search and grep, git/jj VCS, virtual filesystem, shell
parsing and output minimisation, diffing, structural editing, file walking, AST, and voice
input. `nproc`-compatible thread accounting still honours `OMP_NUM_THREADS`.

### Observability

- `rabid stats`: a local dashboard over the session database.
- Structured logs with rotation, per-tool timing, token and cost accounting.
- Install tests (binary, tarball, source) plus a `--smoke-test` probe that exercises native
  workers end to end.

---

## Layout

| path | what it is |
|---|---|
| `packages/coding-agent` | the CLI (`rabid`), tools, prompts, session runtime |
| `packages/agent` | agent loop and tool-calling state machine |
| `packages/ai` | provider clients with streaming |
| `packages/catalog` | model catalog, provider descriptors, model policy rules |
| `packages/tui` | differential-rendering terminal UI |
| `packages/natives` | napi bindings over the Rust crates |
| `packages/schema` | schema validation with a JIT runtime |
| `packages/wire` | RPC wire protocol |
| `packages/stats` | `rabid stats` dashboard |
| `crates/*` | Rust crates: text, grep, VCS, VFS, shell, diff, edit, AST, walker, voice |
| `sdk/` | Python, Go and Rust clients for embedding the harness |
| `.rabid/` | this repo's own commands and project tools |

## Requirements

- Bun (package manager and runtime)
- Rust toolchain pinned by `rust-toolchain.toml` (only for `packages/natives` and `crates/*`)

## Getting started

```sh
bun install
bun run check        # oxlint + oxfmt + tsc + cargo check
bun test             # TypeScript test suite
bun run test:rs      # Rust tests (nextest + doctests)

cd packages/coding-agent && bun run src/cli.ts --help
```

## Configuration

`~/.rabid/config.yml` (settings), `~/.rabid/models.yml` (models and providers),
`~/.rabid/mcp.json` (MCP servers), `~/.rabid/skills/` (skills). Project overrides live in
`<repo>/.rabid/`.

## License

MIT — see [LICENSE](./LICENSE). Attribution in [CREDITS.md](./CREDITS.md).
