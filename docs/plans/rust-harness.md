# Plan: `rabid-rs` — the harness rewritten in Rust, with a Bevy UI

Status: draft · 2026-12-05

## Goal

A second implementation of the harness, **entirely in Rust**: agent loop, providers, tools, sessions, MCP,
skills, RPC server, and a native desktop UI built on Bevy. It:

1. **Keeps the technical specs of the TypeScript harness.** Same RPC protocol, session files, config files,
   tool names/schemas/results, prompts, slash commands, keybindings and behaviour as the TUI and `rabid web`.
   A session started in one opens in the other. Conformance is checked by tests, not by eye (see
   "Spec and conformance").
2. **Matches the `rabid web` design exactly** in its Bevy UI (palette, typography, layout, components; the
   web CSS is the spec).
3. Adds what neither has today: a toggleable **artifact pane** with live web previews (offscreen Chromium,
   no webview) and **live 3D** of `scene3d` builds rendered natively in Bevy, inside user-splittable panes.

Constraints:

- **Nothing in the TypeScript harness, the TUI or the web UI is deleted or rewritten.** They stay the
  reference implementation and keep shipping. The only TS changes are additive (fixtures exporters,
  one RPC command, a palette generator).
- **The Rust harness will become its own repository.** It lives in one self-contained directory with its own
  Cargo workspace from day one, so it can be split out with history (`git filter-repo --subdirectory-filter`).
- **No webview.** Chromium (offscreen, via CEF) is allowed only for web previews and the browser tool.

## Size of the job, honestly

| TypeScript package | lines (non-test) | Rust plan |
|---|---|---|
| `coding-agent` (tools 82k, session 69k, modes 51k, web 29k, cli 29k, extensibility 24k, config 17k, task 16k, eval 15k, mcp 11k, lsp 10k, …) | 530k | ported module by module (below) |
| `tui` | 194k | **not ported**: replaced by the Bevy UI; its specs (keybindings, rendering rules) carry over |
| `ai` (providers 64k, auth 12k, usage 8k, registry 7k, dialect 6k, …) | 134k | ported |
| `catalog` | 47k | model catalog data: generated into Rust from the same source |
| `utils`, `schema`, `agent` | 38k + 12k + 21k | ported (`schema` mostly replaced by serde + `schemars`) |
| `stats`, `mnemopi`, `metaharness`, `collab-web`, `snapcompact`, … | ~70k | triaged per module: port, later, or drop |

Already in Rust and **napi-free**, reusable as-is: `rabid-shell` (42k, the bash runtime), `rabid-builtins`
(112k, coreutils), `rabid-edit` (30k), `rabid-vcs` (14k), `rabid-predict` (8k), `rabid-walker` (8k),
`rabid-vfs` (6k), `rabid-ast` (6k), `rabid-iso` (5k), `rabid-voice` (4k), `rabid-diff` (1k). Only
`rabid-natives` (the napi binding layer) is TS-specific. That is ~240k lines of the hardest parts (shell,
editing, AST, VCS) already done.

The TS side is ~1M lines; a 1:1 port is not the target. Rust code is denser, the TUI is not ported, and the
long tail is triaged. It is still a multi-quarter effort, so the plan is built to **ship something useful
early** and grow (strangler pattern), not to land a big bang.

## Repository layout

```
rabid-rs/                         self-contained; becomes its own repo later
  Cargo.toml                      own [workspace]; Bevy kept out of the TS repo's napi workspace
  spec/                           conformance fixtures exported from the TS harness (see below)
  crates/
    rabid-wire/                   protocol types, generated from rpc-wire.schema.json (client + server side)
    rabid-config/                 ~/.rabid/agent: config.yml, models.yml, mcp.json, local-only.yml, rules,
                                  AGENTS.md / context files, profiles, settings — same files, same schema
    rabid-catalog/                model catalog, generated from packages/catalog
    rabid-ai/                     providers (Anthropic, OpenAI/Responses, Google, OpenAI-compatible/local
                                  llama, …), streaming, auth + OAuth, usage/cost, registry, dialects, retry
    rabid-session/                session storage (same JSONL format), tree/fork/branch, compaction,
                                  handoff, history.db / agent.db (same SQLite schemas)
    rabid-prompt/                 system prompt assembly; embeds packages/coding-agent/src/prompts/*.md
                                  (273 files) verbatim and renders the same templates byte-identically
    rabid-tools/                  every built-in tool: read, write, edit, bash (rabid-shell), grep/glob
                                  (rabid-walker), ast tools (rabid-ast), vcs/gh, ask, todo, task/subagents,
                                  fetch/search, browser (CDP over chromiumoxide), eval/python, image gen,
                                  scene3d, memory, … — same names, JSON schemas, result `details`
    rabid-scene3d/                the scene3d generator ported from tools/scene3d.ts, plus the shared
                                  Scene3DPart types the Bevy renderer reads
    rabid-mcp/                    MCP client (rmcp): stdio/http transports, lazy servers, xd:// index
    rabid-lsp/, rabid-dap/        language/debug servers
    rabid-ext/                    skills, slash commands, custom commands, hooks, plugins (see Extensions)
    rabid-agent/                  the agent loop: turns, tool dispatch, approvals, steer/follow-up/interrupt
                                  queues, goal mode, /btw, subagents, budgets
    rabid-rpc-server/             --mode rpc and --mode rpc-ui, wire-compatible with the TS server
    rabid-artifacts/              visual artifact discovery (port of artifacts/collect.ts)
    rabid-ui/                     the Bevy desktop UI (theme, panes, transcript, artifacts)
    rabid-cli/                    the `rabid-rs` binary: UI by default, --mode rpc/rpc-ui/print, `web`
  shared/ (symlinks or path deps until the split; see "Splitting the repo")
    -> ../crates/rabid-{shell,builtins,edit,vcs,predict,walker,vfs,ast,iso,voice,diff}
```

Binary name while both exist: `rabid-rs` (no clash with `rabid`). It reads and writes the same
`~/.rabid/agent` directory by default (that is the spec); `RABID_HOME` points it elsewhere for testing.

## Spec and conformance

"Same technical specs" is enforced by a fixture suite exported from the TS harness and run against both.

| spec | source of truth (TS) | how Rust conforms |
|---|---|---|
| RPC protocol | `modes/rpc/wire/rpc-wire.schema.json` | `rabid-wire` generated from it (same generator family as `sdk/rust/rabid-rpc/src/wire.rs`) |
| Tool contracts | the tool classes in `tools/` | `scripts/export-tool-specs.ts` dumps every tool's name, JSON schema and description to `spec/tools.json`; a Rust test diffs its own registry against it |
| Prompts | `src/prompts/**/*.md` + render code | embedded verbatim; golden tests render the system prompt for fixed inputs (lean on/off, MCP sets, skills) and compare byte-for-byte with TS output |
| Session files | `session/` writer | fixtures of real sessions (fork, tree, compaction, subagents); Rust must read every one and write files TS reads back identically |
| Config / databases | `config/`, SQLite migrations | schema dumps in `spec/`; Rust migrations must produce the same schema |
| Provider requests | `ai/src/providers` | recorded HTTP exchanges per provider; Rust must send equivalent requests (normalised JSON diff) and parse the recorded streams to the same events |
| Behaviour | the whole harness | **scenario tests**: scripted sessions against a mock provider replaying recorded streams, driven over RPC; the normalised event stream from `rabid --mode rpc` and `rabid-rs --mode rpc` must match |
| Keys, slash commands | `docs/keybindings.md`, `slash-commands/` | exported list; UI tests check bindings exist and do the same thing |
| UI design | `web-client.css`, `web-palette.ts` | generated palette + visual parity test (below) |

The TS harness keeps evolving. Each export script runs in the TS repo's CI and writes `spec/`; a change there
fails the Rust suite until Rust catches up. That diff **is** the porting backlog, and it stays visible.

## How it ships early: UI first, then the core underneath

The Bevy UI talks to the agent through one trait, `AgentHandle` (send commands, receive wire events), with two
implementations:

- `RpcAgent`: spawns a harness as a child process over the RPC protocol (the existing `sdk/rust/rabid-rpc`
  client). Works with **TS `rabid --mode rpc-ui` today** and with `rabid-rs --mode rpc-ui` later.
- `InProcessAgent`: the Rust core in the same process (tokio runtime on its own threads, channels into Bevy).

Because the UI consumes the same wire events either way, it is built and used **before** the Rust core exists
(on top of the TS harness), and the core is swapped in underneath per session as it reaches conformance. The
same events also let the Rust harness serve the existing web client unchanged (`rabid-rs web`, phase 7), so
the web UI spec is honoured by construction.

## Bevy UI

### Threading

The agent runs on a tokio runtime off the main thread. Events go into a `crossbeam_channel`; a Bevy system
drains it each frame into `Messages<AgentEvent>`. Commands go the other way through an `AgentCommands`
resource; no Bevy system ever blocks.

### Theme: the web UI is the design spec

Every colour, font, size, spacing, radius, border, animation and layout rule in the Bevy UI comes from
`web-client.css` / `web-palette.ts`; where the two differ, Bevy is wrong. Each `ui/` module names the CSS
selectors it implements, so a CSS change points at the Rust code to update. A CI parity check renders the same
fixture session in both (the web client in headless Chromium, Bevy offscreen) and flags visual drift.

- `scripts/gen-bevy-palette.ts` (TS repo) reads `WEB_EXPORT_PALETTES` + `COMMON_EXPORT_PALETTE` and writes
  `rabid-ui/src/theme/palette.generated.rs`. Bevy's `Color` has native `Oklcha`, so `oklch(...)` tokens
  translate exactly; `var(--x)` aliases resolve at generation time; a staleness check runs in CI.
- Dark by default (`--bg #0f0b14`, `--accent #ed4abf`, `--link #5ad8e5`, …); light follows the system theme or
  a setting, as on the web.
- Typography: **prose speaks Tiempos Text, chrome speaks Px IBM VGA8** (statusline, composer, segmented
  controls, code, tool output). 16px/1.5 body; 12px meta and section titles (uppercase, 0.06em tracking).
  TTF copies (cosmic-text has no woff2).
- Metrics: radius 10, 44px tap targets, 1px `--hair` borders, `--bg-raised` cards, 3px ctxbar in `--accent`,
  live dot pulse 1.2s, transcript fade-in 0.34s, CAIBI rainbow chip; reduced-motion disables animations.

### Layout

Same structure as the web client, desktop-first:

```
┌ bar: session title · cwd · model chip · [◧ artifacts (n)] · menu ──────────────────────┐
│ statusline chips (mono) ............................................................... │
│ ctxbar ▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔▔                                                       │
├──────────────── transcript ──────────────┬┬──────────── artifact pane ───────────────────┤
│ user / assistant / thinking / tool views ││ [index.html] [scene3d ● live] [logo.svg] ×   │
│                                          ││ ┌──────────────────────────────────────────┐ │
│                                          ││ │  live web preview  /  Bevy 3D viewport   │ │
│ strip: queued messages, todos            ││ └──────────────────────────────────────────┘ │
│ composer (mono) · send mode seg · ⏎      ││ path · revision · open externally · reload   │
└──────────────────────────────────────────┴┴──────────────────────────────────────────────┘
```

- **Artifact toggle**: the bar button and `Ctrl+.` (configurable) open or close the artifact pane of the
  focused conversation. Closed by default; new artifacts show a count badge on the button. Setting
  `artifacts.autoOpen` (default off) opens it on the first artifact of a turn.
- A pane too narrow to split (under ~900px) shows artifacts as a tab beside the transcript (the web's `.tabs`).
- Sheets and dialogs keep the web's modal sheet with scrim, centred on wide windows.

### Split panes

Same model as the web's `SplitHost` (`web-client.js`, "chat & split views"):

- **Layout tree**: `Pane { content }` and `Split { dir: h | v, ratio, a, b }`, rendered as nested flex nodes
  with the 6px `.divider`. Drag to resize; double-click resets to 50/50. Saved per root conversation in
  `~/.rabid/desktop/layout.json`.
- **Pane contents**:
  - `Chat { session }`: a full conversation. Each chat pane has its own agent session, so panes run
    independently and can sit in **different directories**. A new split opens a different conversation (a
    running session in another directory, else the newest saved one there) or a placeholder; "Open another
    directory…" retargets a pane. Two panes on the same session share it and both stream live.
  - `Artifacts { follows, pinned? }`: the artifact view is a pane kind in the same tree, so a web preview can
    sit beside a live 3D scene, or two sessions' artifacts side by side.
- **Commands** (pane menu as on the web, plus configurable keys): split right `Ctrl+\`, split down
  `Ctrl+Shift+\`, close pane `Ctrl+W` (collapses into its sibling, never the last pane), focus `Ctrl+1…9` /
  `Ctrl+Alt+arrows`. Up to 4 chat panes (the web's `MAX_SPLIT_PANES`); artifact panes do not count.
- **Focus**: the focused pane gets the `--ring` outline; keys, the composer and `Ctrl+.` act on it.

### Transcript and controls

- Chat streaming, collapsible thinking, queued steer/follow-up chips with removal.
- **Local model slots** (`local_slots.rs`): a loopback poller reads the llama manager's `/api/state` every 2 s
  (`$RABID_LLAMA_MANAGER`, default `http://127.0.0.1:8090`; non-loopback refused). Panes on the local model get
  a `local N slots` chip after the model pill (amber `· shared` when more local panes work than there are
  slots); the agent hub opens with the slot block (context bar per slot, queued count, warnings). Nothing is
  drawn when the manager or the slot data is missing.
- **Steering: type, `Esc`, then `Enter`** (same as `rabid web` now does). While the agent works the composer
  stays editable. `Enter` alone uses the send mode (default follow-up). `Esc` arms a steer for the typed
  message: the segmented control shows Steer and the composer border turns `--accent`; nothing is sent and
  the turn is not interrupted. `Enter` then sends it mid-stream (`streamingBehavior: "steer"`); a second `Esc`
  disarms; `Esc` first closes an open slash menu. Interrupt stays separate: stop button, or `Ctrl+C` on an
  empty composer.
- Markdown via `pulldown-cmark` → Bevy text spans; code highlighted with `syntect` using the palette's
  `syntax*` tokens; tables as grid nodes; images inline.
- Native tool views: bash, edit/write diff (`rabid-diff`), read, grep/glob, task/subagent, scene3d (thumbnail +
  "show in artifacts"), html writes ("show in artifacts"), generic JSON fallback so a new tool never breaks
  the transcript.
- Composer: slash menu, `!command`, image attach (drag-and-drop, paste).
- Dialogs: select, confirm, input, editor, ask (multi-question), tool approvals, OAuth `open_url` (system
  browser).
- Sheets: models, thinking, fast/slow, compaction, queue modes, sessions (start, resume, switch, fork, tree,
  rename, compact, handoff, export), subagents, todos, goal, `/btw`, accounts, file browser, settings.
- Virtualised transcript: only on-screen entries are UI nodes; heights cached per entry.

## Artifacts

### Model and discovery

`Artifact.kind`: `image | svg | webpage | scene3d | model` (`.glb/.gltf` through Bevy's glTF loader).
Sources, merged by id (absolute path, or `scene3d:<session>` for a live scene before its first emit):

1. **On open/resume**: `get_visual_artifacts` (new RPC command; TS side wraps `collectVisualArtifacts`,
   Rust side is the `rabid-artifacts` port) — transcript tool calls + bounded workspace scan.
2. **Live**: `tool_execution_end` of `write/edit/apply_patch/ast_edit/generate_image/image_gen`
   (`resolvedPath/imagePaths/...`) and of `scene3d` (`details.parts`, `details.path`).
3. **Files changed by `bash`/`eval`**: a `notify` watcher on known paths (150ms debounce) bumps `revision`;
   unknown new files come in on the next `get_visual_artifacts` at `agent_end`.

### Web preview: offscreen Chromium, no webview

There is no system webview (`wry`, WebKitGTK, WebView2) and no browser window. Pages render in **Chromium
offscreen** via CEF (`bevy_cef` or a thin `cef-rs` integration):

- Each CEF paint is copied into a Bevy `Image` shown in the pane, so sheets, dialogs and toasts sit on top
  normally, identically on X11, Wayland, macOS and Windows.
- Mouse, wheel and keys over the pane are forwarded: JS, canvas and WebGL work.
- On `revision` change: reload, restore scroll.
- The CEF runtime (~100+ MB) downloads on first use into `~/.rabid/`; until then the pane shows the path and
  a download button. The browser *tool* (CDP) reuses the same Chromium.
- Pages load from `file://` in an isolated profile with no access to the app; network off by default, with a
  per-artifact toggle for pages that pull CDN scripts.
- Behind a `WebPreview` trait (`load`, `reload`, `resize`, `forward_input`, `texture`).

### Live 3D (scene3d)

Every `scene3d` call returns the whole part list so far, so the pane never waits for `emit`:

1. `tool_execution_start(scene3d)` → the chip shows a live dot and "building · op massing".
2. `tool_execution_end(scene3d)` → diff new `parts` against the scene **by `tag`**: new parts scale in from
   their base and fade in (250ms, slightly staggered for `city`-sized batches), changed parts tween, removed
   parts fade out.
3. Orbit camera frames the bounds and eases as the scene grows, **until the user moves it** ("re-frame"
   button, double-click).
4. After `emit`, a footer toggle switches between the native view and the emitted three.js page (web preview).

Renderer parity with the three.js output (`scene3d.ts` ~L4250–4700): all 12 shapes (box, cylinder, sphere,
capsule, cone, frustum, chamfered, torus, icosahedron, wedge, dome with its 5 profiles, sign with text
texture); `detail` window grids with recess carving; materials (stone 0.88/0.02, glass 0.16/0.65, metal
0.32/0.9, accent 0.6/0.15, emissive windows #ffb347, lit glazing #ffd27a, dark glass); background #0b1220,
hemisphere #bcd4ff/#1a2230, key #fff2d8 with shadows, rim #7fa8ff, fog r·3.4→r·11, ground #1b2330, ground fit
and `free`/`ground` flags; hover labels. Meshes come from a pure `part_mesh(&Scene3DPart)` cached by part
hash. Since `rabid-scene3d` ports the generator too, the tool and the renderer share one Rust type.
Parity test: fixture scenes rendered by Bevy and by the three.js page at the same camera, perceptual diff.

## Extensions

TS extensions and plugins are JavaScript modules; a Rust harness cannot load them natively. Proposed:

- Skills, slash commands written as markdown, custom commands, rules, AGENTS.md, MCP servers: **same files,
  fully supported** (they are data, not code).
- Hooks: same config; shell hooks run as today.
- JS extensions/plugins: supported **out of process** — the extension runs under Bun/Node in a small host that
  speaks the existing RPC host-tool/host-URI protocol (already in the wire schema and the Rust SDK). No JS
  engine embedded in the harness. Open point: confirm this is acceptable (alternative: embed `deno_core`).

## Phases

| # | scope | done when |
|---|---|---|
| 0 | **Foundations** (≈2 weeks): `rabid-rs/` workspace, CI, boundary check; spike Bevy text input/IME, offscreen CEF on all OSes, fonts; TS export scripts for `spec/` (tool specs, prompt goldens, session fixtures, recorded provider streams, scenario recorder + mock provider) | spec suite runs (all red for Rust) |
| 1 | **Bevy UI over the TS harness** (`RpcAgent`): theme, bar/statusline/ctxbar, transcript + markdown, composer, Esc→Enter steering, tool views, dialogs + approvals, slash menu, sheets, split panes | daily-drivable desktop app, agent still TS |
| 2 | **Artifacts**: `get_visual_artifacts` (TS), artifact panes, image/SVG/glTF, live web preview, live scene3d with parity tests | artifacts and live 3D work on the TS harness |
| 3 | **Rust core MVP**: `rabid-wire` + `rabid-rpc-server`, config, sessions (read/write compatible), Anthropic + OpenAI-compatible/local providers, agent loop with queues/approvals, prompt goldens, core tools (read, write, edit, bash, grep, glob, ask, todo) | core scenarios pass on `rabid-rs --mode rpc`; UI switches to `InProcessAgent` for those sessions |
| 4 | **Breadth**: remaining providers + OAuth/auth broker, MCP (lazy, xd://), skills/commands/hooks, compaction + handoff, subagents/task, LSP, memory, fetch/search, browser (CDP), eval/python, image gen, scene3d tool port, security/secrets, goal, /btw | tool-spec diff empty; scenario suite green |
| 5 | **Long tail triage**: per module (advisor, autoresearch, collab, commit, stats, hindsight, slm, stt, tiny, cleanse, dap, …) decide port / later / drop, with the user | every module has a decision; "port" ones green |
| 6 | **Headless parity**: print mode, `--mode rpc` for SDK users (Go/Python/Rust SDKs pass their tests against `rabid-rs`) | SDK suites green against both |
| 7 | **`rabid-rs web`**: serve the existing web client (copied assets) over the Rust server, same HTTP surface and auth as `docs/web.md` | web client works unchanged against Rust |
| 8 | **Split the repo** (below) | `rabid-rs` builds and tests standalone |

Phases 1–2 (UI) and 3 (core) can run in parallel after phase 0.

## Splitting the repo

- Boundary rule from day one, checked in CI: code under `rabid-rs/` depends only on itself and the napi-free
  crates listed above; never on `packages/`, `rabid-natives`, or the root workspace.
- At the split, the shared napi-free crates move to the new repo (they are the Rust harness's core). The TS
  repo then depends on them by git/crates.io version through `rabid-natives`, so both harnesses keep one
  shell/edit/AST implementation.
- `spec/` export scripts stay in the TS repo and publish fixtures as a versioned artifact the Rust repo pulls,
  so conformance keeps working across the two repos.
- History: `git filter-repo` on `rabid-rs/` plus the moved crates.

## Additive TS-side changes

1. `get_visual_artifacts` RPC command wrapping `collectVisualArtifacts`; schema + `gen:rpc`.
2. `VisualArtifactKind` gains `model` (`.glb/.gltf`).
3. `scripts/gen-bevy-palette.ts` + staleness check.
4. `spec/` export scripts: tool specs, prompt goldens, session fixtures, provider recordings, scenario
   recorder + mock provider.
5. Done already: `rabid web` steering is `Esc` then `Enter` (`web-client.js`, CHANGELOG, `docs/web.md`).

## Risks and open points

- **Scale and drift**: ~1M TS lines, and the TS harness keeps moving. Mitigation: strangler path (UI ships
  first on TS), conformance diff as the visible backlog, long-tail triage instead of a full port.
- **Extensions**: JS extensions run out of process (above); needs confirmation.
- **Font licence**: Tiempos Text comes from a *retail webfont* kit; a desktop app usually needs a different
  licence. Fallback: an open serif such as Source Serif 4. Px IBM VGA8 (CC BY-SA 4.0) needs attribution.
- **CEF weight and upkeep**: large runtime, frequent Chromium security updates. Download on first use, pin per
  release.
- **Bevy churn**: pin one version; upgrade between phases, never mid-phase.
- **Text editing/IME in Bevy UI** is the least mature part of the stack; phase 0 must prove it.
- **Shared `~/.rabid/agent`**: both harnesses writing the same files and SQLite databases at once must be safe
  (WAL, the same lock files as TS); covered by a scenario test that runs both concurrently.
- **Compile times**: dynamic linking and a fast linker in dev; the separate workspace keeps Bevy out of the TS
  repo's `cargo` runs.
