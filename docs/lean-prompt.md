# Lean prompt for small local models

A default session sends the model its whole surface up front: every tool schema, one catalog line per mounted `xd://` device (255 for the `rea` MCP server alone), one route line per MCP tool, each MCP server's instructions, and a long system prompt. Measured on the first request of a session with four MCP servers that is ~131k characters (~34k tokens) — most of a 12 GB card's usable context.

`prompt.lean: true` keeps only an index and lets the model pull detail on demand.

```yaml
prompt:
  lean: true
tools:
  disabled: [calculate, deps, eval, python_eval, task, wait, web_search, rag]
```

Per-model, via the `profiles` block (a `lean` flag overrides `prompt.lean` for the matching model, so a cloud model keeps the full prompt):

```yaml
profiles:
  llama-rabid/qwen3-14b*:
    lean: true
    tools:
      disabled: [calculate, deps, eval, python_eval, task, wait, web_search, rag]
```

## What changes

| Part of the first request | Default | Lean |
| --- | --- | --- |
| `xd://` device catalog | one line per device (~52k chars) | one line per MCP server plus built-in device names |
| MCP route list | up to 64 lines (~14k chars) | dropped (a route is `xd://<device>`) |
| MCP server instructions | up to 4000 chars per server | dropped |
| Devices mounted after the prompt was built | one notice line per device | the same per-server index |
| System prompt | full (~19k chars template) | core rules only: no UI-craft, delegation, long Verify/Delivery/Critical sections |
| Tool schemas | every enabled tool | unchanged — trim with `tools.disabled` |

Measured with the capture method below: 131,584 chars default → 48,203 lean → 26,128 lean with `tools.disabled` above (7 top-level tools). That figure includes the user's own `AGENTS.md`.

## Servers that start on demand

The index only fixes what the model *reads*. A connected server still costs a process and its tool list, whether the chat uses it or not. Mark such a server `lazy` in `mcp.json`:

```json
{ "mcpServers": { "rea": { "type": "stdio", "command": "npx", "args": ["-y", "rea-agents@6.9.0", "mcp"], "lazy": true } } }
```

- The first session that sees the server connects it normally and caches its tool list (`agent.db`).
- Every later session mounts the cached tools — they show in the index and in `read xd://` — and does **not** start the process. The first call to one of its tools starts it (a few seconds), swaps in the live tool list and runs the call.
- Changing the server's config invalidates the cache; the next session connects once to refill it.
- Server instructions and resources of a lazy server appear only after it has started.

## Discovering devices

The lean prompt tells the model:

```
- MCP rea: 255 tools → read xd://mcp__rea_*
```

A glob is matched against device names, so the agent can rummage across every server by keyword: `read xd://*decompile*`, `read xd://*screenshot*`. `read xd://mcp__rea_*` lists the matching devices with one-line summaries (`N of M mounted tool devices match.`); `read xd://<tool>` returns docs and the JSON schema; `write xd://<tool>` executes. Only `*` is a glob character. Skills are already an index (name plus one-line description) and are unchanged.

## Measuring

Point a throwaway profile at a local HTTP server that records the request body of `POST /v1/chat/completions` and answers with a one-chunk SSE stream, run `rabid -p "hi"` with `RABID_PROFILE` set to that profile (stdin from `/dev/null`), and sum the `system` message and `tools` lengths.
