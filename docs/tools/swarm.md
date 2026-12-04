# swarm

> Ask several models the same prompt at once and return every answer. Before any request, the user picks the final model set — the loaded local llama model, other local presets, and any authenticated provider.

## Source
- Entry: `packages/coding-agent/src/tools/swarm.ts`
- Shared inventory/inference: `packages/coding-agent/src/swarm/models.ts`, `packages/coding-agent/src/swarm/runner.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/swarm.md`
- Registration: `packages/coding-agent/src/tools/index.ts` (`BUILTIN_TOOLS`), `tools/builtin-names.ts`.
- UI twin: `Alt+S` (`app.swarm`) opens the same inventory and inference from the client side (`docs/swarm.md`).

## Inputs

| Field | Required | Meaning |
| --- | --- | --- |
| `prompt` | yes | The question, sent verbatim to every selected model. |
| `models` | no | Selectors (`provider/id`) offered preselected. The user still confirms the set in the dialog. |
| `maxTokens` | no | Output cap per answer (default 4096). |

## Behaviour

- **Asks first.** Every call lists the reachable models in a multi-select dialog: requested selectors first, then the session/loaded-local model, then local presets, then providers. Models the caller named (else the session/loaded-local model) open already ticked, so Enter starts that set and the user can toggle any row. The dialog descriptions mark local models `loaded` or `not loaded` using the llama manager probe (`/api/state`, 800 ms deadline; manager down degrades to no annotation). Nothing is sent until the user confirms.
- **Space ticks, Enter submits.** Highlighting a row does not select it. If a submission arrives with nothing ticked, the dialog is shown once more with an explicit "press Space to tick one" question instead of silently starting an empty swarm; a second empty submission is treated as "no models selected" and the call returns without spending inference.
- **Budgets.** A second dialog asks context, thinking, and answer tokens. Limits are computed from the selected models: context is the smallest window (the llama manager's configured context for a local preset, else the advertised window; 32k when none is known), thinking is what remains after a prompt reserve and a minimum answer, and the answer is bounded by the models' `maxTokens` caps. Presets are nice sizes within those limits; `Other` accepts `8k`, `1,024`, or `off`. Headless calls use the defaults (full window, 4k thinking, 4k answer).
- **Provider mapping.** The answer budget becomes `maxTokens`. A positive thinking budget is sent as reasoning effort `medium` with a custom budget, which llama.cpp receives as its reasoning-budget field and Anthropic-style providers as the thinking budget; `off` sends `disableReasoning`.
- **Concurrency.** One `streamSimple` request per selected model, issued concurrently, all with the same prompt. Answers keep the selection order.
- **One-shot.** No tools, no session history, no transcript writes. Each request uses the session's auth resolver and session id, so OAuth refresh and account routing behave like a normal turn.
- **Visible in the panel.** The run is published on the session bus (`swarm:run`) and mirrored into the `Alt+S` panel: open it during or after the call to read every answer. `Esc` there publishes `abort` back, cancelling the agent's run without touching the agent turn.
- **Result.** A text block per model (`## provider/id` then the answer). Answers longer than 8,000 characters are truncated with `… [truncated]`. A model that returns no visible text is reported as `error: Empty answer`. A submission with no model ticked is re-asked once; a second empty submission returns `no models were selected` and nothing is sent.
- **Cancellation.** A dismissed dialog, or an empty selection, returns a "not started" result without spending inference. An aborted turn marks in-flight answers `aborted`.

## Errors

- `unknown or unavailable models` — a `models` selector is not in the reachable inventory; the message lists what is available.
- No UI and no `models` argument — the headless path cannot ask a human, so the call reports that the swarm did not start. Headless callers must pass `models` explicitly.
- A host without `askDialog` falls back to a single-model `select`.

## Why it exists

The agent can spend provider credits and VRAM on a question better answered by more than one model, but the choice of models is the user's: which local weights are loaded, which provider account is billed, and how many answers are worth the cost. The tool therefore treats model selection as a human decision and only then runs the fan-out.
