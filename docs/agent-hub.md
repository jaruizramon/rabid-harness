# Agent Hub

Agent Hub is the interactive TUI for watching and controlling subagents associated with the current session. It combines a live roster, per-agent activity and usage, transcript access, steering, revive, and kill controls. The main agent is not listed because its conversation is the ambient session view.

The Hub also discovers parked subagents from the current session's persisted artifacts when a session is resumed. Advisor transcript files appear as read-only rows.

## Open the Hub

| Input          | Behavior                                                                                       |
| -------------- | ---------------------------------------------------------------------------------------------- |
| `Alt+A`        | Open Agent Hub through `app.agents.hub`, even when the roster is empty. Inside the Hub, it switches between the list and [swarm](#swarm-view) views. |
| `Ctrl+S`       | Open or close the same Hub through the legacy `app.session.observe` action.                    |
| `/swarm [n]`   | Create `n` worker panes (asks when `n` is omitted; `0` adds none) and open the swarm view.     |
| Double-tap `←` | Open the Hub from an empty main-session editor when the current session has an agent to show.  |

Run `/hotkeys` to see the active chords. Remap either action in `~/.rabid/agent/keybindings.yml`:

```yaml
app.agents.hub: Alt+A
app.session.observe: Ctrl+S
```

The double-`←` gesture is not a keybinding action. While focused on a subagent, double-`←` returns to the main session instead of opening the Hub.

## Roster and inspector

The roster updates from the session's agent registry and progress events. Its responsive rows show:

- status (`running`, `idle`, `parked`, or `aborted`), agent identity, parent, and unread IRC count;
- model role, resolved model, and age since last activity;
- assigned task or current activity;
- cost, active time or elapsed span, request count, tool-call count, and tokens.

The header aggregates status and usage across measured agents. When a local model is loaded in the llama manager and at least one agent (running, or parked with a live session) uses a `llama-rabid`/`local-llama` model, a line under the totals reads `local: qwen4-35b-a3b-uncensored · 2 slots · 0 busy · 2 local agents`. When more local agents are running than the engine has slots, it turns into a warning: `2 local agents share 1 slot — they run one at a time`. Slot counts come from the manager's `slots`/`busy` fields and are polled every ~2 s only while the Hub is open; if the manager is unreachable or reports no slot data, the line shows only what is known (or is omitted). Collab guests never show it.

Press `t` to switch between the operationally ordered flat roster and a parent/child tree. Press `/` to filter agents by id or display name.

On a wide terminal, the selected agent's inspector appears beside the roster. On a narrow terminal, press `Tab` to replace the roster with it. The inspector adds:

- the current tool and arguments, last intent, and retry state;
- context-window use when available;
- parent and child lineage;
- output and patch paths, plus isolated-worktree branch metadata when present.

Metrics depend on the progress or persisted usage data available for that agent. Missing data appears as `usage —` rather than an estimate.

### Roster controls

| Key or input                | Action                                                                       |
| --------------------------- | ---------------------------------------------------------------------------- |
| `j` / `k`, `↑` / `↓`, wheel | Select an agent.                                                             |
| `Enter` or click            | Open the selected agent.                                                     |
| `t`                         | Toggle flat and parent/child views.                                          |
| `/`                         | Filter agents by id or display name.                                        |
| `1` / `2`                   | Switch between Agents and Activity sections.                               |
| `Tab`                       | Toggle the inspector on narrow terminals.                                    |
| `PageUp` / `PageDown`       | Scroll an open inspector.                                                    |
| `r`                         | Revive the selected parked agent.                                            |
| `x`                         | Abort a running turn if necessary, then kill and release the selected agent. |
| `Esc`                       | Clear an active filter first, then close the narrow inspector or the Hub.    |

Only `parked` agents can be revived. `x` is immediate; use it only when you intend to discard that agent instance.

## Activity log

Press `2` for the combined activity log; `1` returns to the roster. The log includes responses, tool calls, IRC messages, and lifecycle activity. `Enter` opens the selected entry's agent transcript at that entry when an anchor is available.

- `f` cycles All, Errors, Responses, and Tools filters.
- `s` cycles the scope between all agents, the selected agent, and its subtree.
- `/` searches the activity log.
- `Space` toggles following the newest entry; manual selection pauses following.
- `Esc` clears the search first, then closes the Hub.

## Swarm view

Press `Alt+A` inside the Hub (or run `/swarm`) to switch from the list to the swarm view, where every agent is on screen at once and each has its own input:

- **Orchestrator pane** (top): the main session — its latest transcript lines, its model, and an input that prompts it (or steers a running turn).
- **Worker panes**: one per live, idle, or parked subagent, plus one per `/swarm` worker that has not started. Each shows the agent's newest transcript lines (messages, tool calls, first line of each tool result), a status line (`● intent… (elapsed · ↓ tokens)` while running), its model and elapsed time in the title rule, and an input. Nested subagents get their own tier below the top-level workers.
- **Global input** (bottom, `◆ All workers (n) ›`): sends the same message to every worker pane, including parked ones (revived) and `/swarm` workers that have not started (started).
- **Wires**: every pane hangs off one spine from the orchestrator. While an agent runs, current flows along its wire toward the orchestrator; a sent message travels as a pulse from the orchestrator to the panes it reached, and each recipient's border flashes when it arrives.

Pane inputs use the same delivery as an agent's own transcript input: revive if parked, steer if running, prompt if idle. A failed delivery puts the error on that pane's status line and keeps the text in its input.

### `/swarm` workers

`/swarm 4` (or `/swarm` and answer the prompt) adds four panes named `worker-1`…`worker-4` and opens the swarm view. A worker is only a reserved id until its first message: that message becomes the task of a keep-alive `task` subagent, so no model turn runs before there is work. Messages sent while it starts are delivered once it is live. Workers stay in the swarm view for the session; `/swarm 0` reopens the view without adding any.

### `/worker-model`

Type `/worker-model` in a pane's input to open the model picker (the same list as `/model`) for that pane only:

| Pane         | Effect                                                                                     |
| ------------ | ------------------------------------------------------------------------------------------ |
| Not started  | The worker starts on the picked model.                                                     |
| Live/parked  | Session-only model switch for that subagent (revived if parked); the main session is untouched. |
| Orchestrator | Session-only switch of the main session's model, like `/switch`.                           |
| Global input | Applies the pick to every worker pane.                                                     |

`/worker-model <selector>` (e.g. `/worker-model deepseek/deepseek-flash`) applies a model without the picker. The outcome appears in the footer.

### Swarm view controls

| Key or input           | Action                                                                  |
| ---------------------- | ----------------------------------------------------------------------- |
| `Tab` / `Shift+Tab`    | Next / previous input (orchestrator → workers → global input).          |
| `↑` / `↓`              | Move to the pane above / below; `↓` from the last row reaches the global input. |
| `←` / `→` (empty input) | Move to the neighbouring pane in the row.                               |
| `Enter`                | Send the focused input. On an empty worker input, open that agent.      |
| `PageUp` / `PageDown`, wheel | Scroll when panes do not fit.                                     |
| Click                  | Focus a pane's input.                                                   |
| `Alt+A`                | Back to the list view.                                                  |
| `Esc`                  | Clear the focused input; when it is empty, close the Hub.               |

Panes shrink their transcript lines to fit the terminal, down to one line, then scroll. Terminals 70 columns or wider get two columns of worker panes with the spine between them. Collab guests see the worker panes and inputs but no orchestrator pane, `/swarm` workers, or `/worker-model`. Tern (native) terminals show the swarm view as its text rows.

The swarm view is unrelated to the `Alt+S` [swarm panel](./swarm.md), which sends one prompt to several models without creating agents.

## Read and steer a subagent

For a normal local subagent, `Enter` or click focuses the main TUI on that agent's session and closes the Hub. Focusing a parked agent revives it. The transcript, status line, and editor then belong to that subagent:

1. Read its live transcript and tool activity.
2. Type a message and press `Enter` to steer a running turn or prompt an idle agent.
3. Press `Esc` with an empty editor, or double-tap `←`, to return to the main session.

Steering uses the normal prompt path, so the message and response are written to the subagent's persisted session history. While a subagent is focused, `Esc` returns to the main session; it does not interrupt the subagent.

Contexts without a local focusable session use the Hub's full-screen transcript viewer instead. This includes collab guests, advisor rows, and aborted agents; advisor and aborted transcripts are read-only. The viewer incrementally tails the file-backed transcript and provides an input line only when the selected agent can be messaged. Sending there has the same semantics: revive if parked, steer if running, and prompt if idle.

## Pinned jump list and click to focus

While subagents run, a pinned `Subagents` block above the editor lists every live agent — sync task calls and detached background spawns alike.

The list stays short: it shows a few rows plus an expander (`display.pinnedAgents: collapsed`, the default), lists everything (`full`), or hides entirely (`off`). Clicking the expander toggles between the two while `tui.mouse` is on.

Set `display.subagentLivePreview: true` to add a second line under each row showing what that agent is doing: its current tool call (or, between calls, the most recent one) with a one-line detail, plus the elapsed time once a call runs longer than five seconds. Off by default.

Enable `tui.mouse` to click live subagent cards and jump-list rows directly in the main session, without opening the Hub first. A click focuses that card's most recent agent (a jump-list row focuses its exact agent); focusing a parked agent revives it. Hovering a live target lights it up first, so you can see what a click will open.

Only rows currently in the live viewport are clickable — retired transcript rows live in terminal scrollback, where clicks cannot map back to content. Enabling capture changes terminal gestures while on: text selection becomes Shift+drag and wheel scroll becomes Shift+wheel. Off by default.

## Persisted agents and advisors

Opening the Hub for a persisted session scans that session's artifact tree. Historical subagent JSONL files become parked rows; a killed agent's tombstone keeps it aborted. Nested subagents retain their parent/child lineage. Output and patch artifacts are attached to the corresponding inspector row.

Advisor transcript files (`__advisor*.jsonl`) appear as `advisor`-kind rows under their owning session. They are observability records, not peers:

- their transcripts can be opened and followed;
- they cannot be messaged;
- they cannot be revived;
- they cannot be killed.

Collab does not replicate advisor rows or serve their transcripts to guests; the host also rejects advisor chat, revive, and kill requests by id.

## Related surfaces

Agent Hub is the human-facing live session view. Adjacent commands and internal URLs serve narrower purposes:

`/agents` is a separate agent-definition/settings hub, not the live roster. It manages discovered agents, enable/disable state, model overrides, prewalk, and advisor selection.

- `/jobs` prints a snapshot of running and recently settled asynchronous tool jobs. It does not replace the per-agent transcript or control view. `/jobs kill <id>|all` cancels running jobs from the command line.
- `history://<id>` gives the coding agent a concise transcript for a live/parked subagent or a retained on-disk transcript.
- `agent://<id>` resolves a subagent's saved final output artifact; it is not the live transcript. Before that artifact exists, a registered agent resolves to its status, the `yield` payloads it has submitted so far, and its latest assistant text.
- `write agent://<id>` steers or follows up with a normal subagent; `agent://all` broadcasts to visible live peers. Messaging a parked subagent revives it. `read history://` lists registered agents and retained on-disk transcripts, refreshing the caller root's persisted roster first, the same as `history://<id>` lookups.
- `read proc://` lists background jobs and project services; `read proc://<id>` inspects status/output without consuming delivery.

Advisor rows are intentionally excluded from the agent-facing peer roster, `history://` index, and `agent://` messaging workflows.

See also [Task Agent Discovery and Selection](./task-agent-discovery.md), [Collaboration](./collab.md), and [Advisor, WATCHDOG.md, and WATCHDOG.yml](./advisor-watchdog.md).
