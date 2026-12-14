# Swarm panel

`Alt+S` (`app.swarm`) opens a fullscreen panel that sends **one prompt to several models at once** and streams each answer back side by side — local llama-server models and hosted providers in the same run.

`/swarm` is a different feature: it creates worker subagents and opens the Agent Hub's [swarm view](./agent-hub.md#swarm-view), where an orchestrator pane, one pane per worker and a global input drive real agents.

## Keys

| Key                     | Action                                                        |
| ----------------------- | ------------------------------------------------------------- |
| `Enter` (prompt)        | Run the prompt against the checked models                     |
| `Shift+Enter`           | Newline in the prompt                                         |
| `Ctrl+Enter` / `Ctrl+Q` | Run from the checklist or results (`app.message.followUp`)    |
| `Tab`                   | Cycle prompt → checklist → results                            |
| `Space`                 | Check or uncheck the highlighted model                        |
| `a` / `n`               | Check all / check none                                        |
| `c` / `t` / `o`         | Cycle context / thinking / answer budgets                     |
| `↑` / `↓`               | Move in the checklist, scroll answers in the results view     |
| `PgUp` / `PgDn`         | Jump ten models, or scroll the results view                   |
| `Esc`                   | Abort in-flight answers; when idle, close the panel           |

The panel opens with the session model checked. The checklist lists every chat model the session can currently reach, with local providers (`llama-rabid`, `local-llama`) first, then hosted providers alphabetically.

A budget row under the header shows the run's token budgets (`ctx 70,144/70,144 · think 4k · out 4k/4k`). With the checklist focused, `c`/`t`/`o` cycle context, thinking, and answer tokens. Limits are recomputed from the checked models: the smallest window wins (for a local preset, the llama manager's configured context; otherwise the window the model advertises), thinking leaves room for a visible answer, and the answer is bounded by the models' output caps. Checking another model refits the budgets automatically.

## What runs

Each checked model gets one request with the same user prompt, issued concurrently and streamed into its own block. Requests are one-shot:

- no tools are attached and no session history is replayed;
- nothing is written to the session transcript or the main turn;
- the answer and thinking budgets chosen in the panel (or the tool dialog) are sent per model; `off` thinking disables reasoning;
- auth goes through the same resolver as a normal turn, so a provider that needs a refresh is handled the same way.

Local llama-server models go through the router exactly like any other request, so the router serves whichever model it currently has loaded. Switching the resident model is `/preset` (or `/llama`); the swarm does not load or unload weights.

An answer that produces no text (for example a reasoning-only response that exhausts its budget before the visible answer) is shown as `error · Empty answer` instead of an empty block.

## The `swarm` tool

The agent has the same fan-out as a tool (`swarm`, see [`docs/tools/swarm.md`](tools/swarm.md)). Before it sends anything it asks the user which models to include: the loaded local llama model, other local presets, and any authenticated provider. The caller may preselect models, but the dialog is authoritative. This is deliberate — model choice spends the user's VRAM and provider credits.

In that dialog `Space` ticks a model and `Enter` starts the swarm with the ticked set; highlighting a row alone selects nothing. The models the agent named (else the session model) open already ticked, so Enter can confirm them directly. A submission with nothing ticked is re-asked once rather than starting an empty swarm.

After the models, the tool asks the run's budgets in the same dialog (tabs: Context, Thinking, Answer). Each tab's maximum is computed from the selected models — context from the v100 manager's configured window or the advertised window, thinking from what the window can spare, answer from the models' output caps — and the default option is preselected, so Enter through the tabs accepts the computed maxima.

The agent's run is mirrored into this same panel: press `Alt+S` while it streams, or after it finishes, to see every answer and error. `Esc` in a mirrored running panel cancels the agent's swarm (the agent turn itself is untouched). The panel is created as soon as the tool starts, so opening it mid-run shows the answers already received and then follows the stream.

The checklist annotates local models with `loaded` or `not loaded` (from the llama manager). A loaded local model is one the router can serve immediately; an unloaded one may be answered by the resident model or fail.

## Remapping

```yaml
app.swarm: Alt+S
```

Set it to `[]` to disable the shortcut.
