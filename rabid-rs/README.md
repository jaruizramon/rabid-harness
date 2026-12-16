# rabid-rs

A native desktop client for the rabid harness, written in Rust with Bevy. It uses the web UI's design (palette, type, layout) and adds live artifacts: images, SVG, and scene3d builds rendered natively as the agent adds parts. It uses no webview. The full plan, including moving the agent core to Rust, is in `../docs/plans/rust-harness.md`.

Status: **phase 1, UI over RPC**. Each pane drives a `rabid --mode rpc-ui` child process ($RABID_BIN or `rabid` on PATH) through the `AgentHandle` trait. A future in-process Rust core plugs into the same trait.

## Run

```sh
cargo run -p rabid-cli --release -- [dirs…] [--continue] [--light] [-- harness args…]
```

Each directory opens in its own pane (up to 4 chat panes).

Closing the app keeps its state: panes, splits and each pane's conversation. Opening it again on the same directories (or with none) brings them all back where they were, conversations resumed. The state is saved per workspace in `~/.rabid/desktop/workspaces/` (the last one also in `~/.rabid/desktop/layout.json`), on exit and whenever a pane changes conversation, so a crash loses nothing. `--fresh` starts clean.

## Keys

The TUI's application shortcuts work here with the same defaults, and remaps in `~/.rabid/agent/keybindings.yml` apply (see `../docs/keybindings.md`). Type `/hotkeys` for the full list.

| Key | Action |
|-----|--------|
| Enter / Shift+Enter | Send / new line |
| Esc, then Enter | While the agent works: steer with the typed prompt (Esc again cancels) |
| Ctrl+C, ■ | Clear the draft (Up recalls it); on an empty draft, stop the agent. Stopping takes queued steers and follow-ups back into the composer, so nothing stale runs after it |
| Queue chips (↪ steer, ⏭ follow-up) | Click the text to edit it in the composer, × to drop it, “clear queue” for all; steers already sent into the live response are dimmed |
| Up / Down | Prompt history (on an empty or recalled draft) |
| `/` | Slash command menu: arrows to pick, Tab or Enter to complete, Esc to close |
| Ctrl+P / Ctrl+Shift+P | Cycle models forward / backward |
| Alt+M, Alt+P, `/model`, click the model pill | Switch model (session only): type to search, ↑↓ / PgUp / PgDn / Home / End, Enter or click to use, Esc clears the search then closes |
| `/login`, `/logout` | Sign in to a provider, e.g. your Claude Pro/Max subscription (browser sign-in; paste the redirect URL if the browser can't reach this machine), or remove a stored account. Claude models then appear in the model picker. |
| +, drop files on the window, Ctrl+V an image | Attach to the draft: images go with the prompt (big ones scaled down), other files as `@"path"` mentions the harness reads into the turn; × on a chip removes it. Sent images show as thumbnails in your message |
| Thinking blocks | Never cut: a long thought scrolls inside its box (wheel over it), following the newest line while it streams until you scroll up; Ctrl+O shows them at full height |
| Todo tool | Its checklist (phases, done/in progress/blocked/abandoned) is always shown open |
| Tables, charts, figures | Markdown tables render as tables; numeric ones (comparisons, rankings, ranges, trends) get the TUI's chart underneath; ```svg answers render as figures in the theme's colors. The harness runs with `--rpc-figures`, so the model knows it may answer with them |
| Selecting text | Drag across any chat text (paragraphs, bubbles, tables, tool output) to select it, double-click for a word, triple-click for a block; Ctrl+C copies (table cells come out tab-separated). Dragging past the top or bottom scrolls |
| Links | Ctrl+click a link to open it in your browser: Markdown links and bare `http(s)://` / `www.` URLs, also inside code and tool output. Holding Ctrl over a link shows a hand |
| Scrolling | Wheel; the scrollbar on the right (drag it, or click the track to page); middle button: press and move to scroll toward the pointer (faster the farther), or click it once and move, until the next click |
| `/resume` | Reopen a saved conversation: this project's, newest first (Tab or “All projects” for every project's); type to search, Enter or click to resume |
| `/usage` | Usage sheet: each provider's quota windows as meters (reset times, warning/exhausted colors) and this session's tokens and cost |
| Alt+A, `/agents`, the agents chip | Agent hub: subagents with status, task, current tool and spend; Transcript (live), Steer, Cancel |
| Alt+S, `/swarm` | Swarm: one prompt to several models at once, answers streaming side by side (also shows the agent's `swarm` tool runs); Stop, Esc closes |
| Esc, ×, click outside | Close a sheet (menu, dialog, model picker) |
| Empty pane: Browse… | Choose the directory in the system file manager (xdg portal) |
| Shift+Tab | Cycle thinking level |
| Ctrl+T | Show or hide thinking; while it shows, every tool card is open (running and failed ones too), and hiding it goes back to opening only finished successes |
| Ctrl+O / Ctrl+Shift+O | Expand all tool output / hide tool activity |
| Ctrl+R | Search prompt history (filtered by the draft) |
| Ctrl+Q, Ctrl+Enter | Send as a follow-up |
| Alt+Up, Shift+Up | Pull the last queued message back into the composer (once the harness confirms it was still pending) |
| F5, Alt+R | Retry the last failed turn |
| Ctrl+G | Edit the draft in `$VISUAL` / `$EDITOR` (terminal editors open in `$TERMINAL` or `x-terminal-emulator`) |
| Alt+Shift+C / Alt+Shift+L | Copy the prompt / the current line |
| Ctrl+. | Show or hide artifacts for the focused session |
| Ctrl+\\ / Ctrl+Shift+\\ | Split right / down |
| Ctrl+W | Close pane |
| Ctrl+1…9, Ctrl+Alt+←/→ | Focus pane |
| Drag a divider / double-click it | Resize / reset to 50:50 |
| In the 3D view: drag, wheel, double-click | Orbit, zoom, re-frame and follow the build |

## Status row

Model pill, then the git chip (`⑂ branch *unstaged +staged ?untracked`, amber when dirty), thinking level, context use and the rest, as in the TUI's status line. Git status is re-read every 3 s per directory.

## Local model slots

Several panes on one local model only run at the same time if the server has several slots. When a pane uses the local rig (provider `llama…` / `local-llama`, or the id of the model the llama manager has loaded), the client reads the manager's `/api/state` every 2 s and shows:

- a `local 2 slots` chip after the model pill, amber and `1 slot · shared` when more local panes are working than there are slots (`2/4 slots` when the engine cut the slots it was started with);
- at the top of the agent hub (Alt+A): `local · <model> · 2 slots`, one context bar per slot (`slot 0  15K / 156K  generating|idle`), `queued N` (open requests no slot has taken yet, from the manager's `queued`; a slot still prefilling is not queued), and the warnings (`2 local agents share 1 slot — they run one at a time`, `engine cut slots to 1 (asked 2): …`).

The manager URL is `$RABID_LLAMA_MANAGER` (default `http://127.0.0.1:8090`). Only `http://127.0.0.1` and `http://localhost` are accepted; anything else is refused with a log line. Without a reachable manager, or for a model that reports no slots (1cat, vLLM, Strata), nothing extra is drawn.

## Development

- UI test scripts can feed harness frames (`frame {…}`) and subagent fixtures, so streaming views are tested without spending tokens.
- `tests/ui/run.sh [script.txt…]` runs UI test scripts offscreen against a throwaway session: synthetic keys and clicks, text checks and screenshots, exits non-zero on a failed check. The step language is documented in `crates/rabid-ui/src/script.rs`; run one directly with `rabid-rs <dir> --script steps.txt`.
- The slot block's test fixture, `tests/ui/fixtures/llama-manager-state.json`, is a real `/api/state` capture; refresh it with `curl -s http://127.0.0.1:8090/api/state`.
- `--screenshot out.png [--after secs]` renders offscreen (no window or compositor), saves a PNG and exits.
- `RABID_RS_TYPE='/m{down}{tab}'` types into the focused composer after 4 s, one step per frame; `{ctrl+t}`-style chords included.
- `RABID_RS_TRACE=1` logs fps, worst frame time, UI rebuild counts, keys and notices once a second.
- `RABID_RS_SCENE_FIXTURE=scenes.json` replays a JSON array of `scene3d` results into the focused session, one per second, so you can test the live 3D view without a model.
- The palette is generated from the web theme: `bun ../scripts/gen-bevy-palette.ts` (`--check` in CI).

Multi-GPU Linux: wgpu may pick a GPU the compositor cannot import frames from. This shows up as "failed to import supplied dmabufs" or "Invalid surface". Set `WGPU_ADAPTER_NAME=<part of the adapter name>` to choose the display GPU, which needs a working Vulkan driver for it.

## Not yet

- Frame rate: capped at 120 fps (vsync applies below that); `RABID_RS_MAX_FPS=<n>` changes it, `0` lifts it. `RABID_RS_FPS=1` logs frame timing every two seconds. Streaming text redraws at most 20 times a second and only rebuilds what changed.
- Plan mode (Alt+Shift+P): its state machine lives in the TUI's interactive mode; the key shows a notice. Also /resume, /tree, /branch, /settings and other TUI-only commands.

- Web previews (offscreen CEF): the pane shows a notice for now.
- glTF model artifacts.
- The Rust agent core (phases 2–8 of the plan).

## Third-party

`crates/rabid-ui/assets/fonts/px-ibm-vga8.ttf` is "Px437/PxPlus IBM VGA8" from VileR's Ultimate Oldschool PC Font Pack (https://int10h.org/oldschool-pc-fonts/), licensed CC BY-SA 4.0.
