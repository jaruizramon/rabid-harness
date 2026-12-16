# `rabid web` — the harness in a browser

`rabid web` serves a phone-first web client from the machine that runs the harness. It is **not a
sandbox and not a re-implementation**: each session is a real `rabid --mode rpc-ui` process started in
the directory you choose, with the same tools, MCP servers, skills, memory, models and credentials as the
terminal UI. The browser speaks the [RPC protocol](./rpc.md) through a transparent WebSocket bridge.

```sh
rabid web                       # 0.0.0.0, port 8321 (or a free port if taken); prints links + QR code
rabid web --host 127.0.0.1      # this machine only
rabid web --port 8300 --cwd ~/code
rabid web --tls-cert c.pem --tls-key k.pem
```

Open the printed `http://<address>:<port>/?token=…` link (scan the QR code from the phone). The link sets
an `HttpOnly` cookie and redirects to `/`, so the token leaves the address bar. The token is generated once
and stored in `~/.rabid/agent/web-token` (mode 0600); override with `--token` or `RABID_WEB_TOKEN` (≥16
characters).

## Security model

Whoever holds the token has **full shell and filesystem access as the user that started the server** —
that is the point, and also the risk.

- Every `/api` and `/ws` request needs the cookie (or `Authorization: Bearer <token>`). Comparison is
  constant-time; 8 failures lock an address out for 60 s.
- The default bind is `0.0.0.0` so a phone can reach it. On plain HTTP the token and the session cross the
  network in clear text: use a trusted LAN, a tailnet (the banner lists `tailscale0` addresses), or
  `--tls-cert/--tls-key`. Use `--host 127.0.0.1` to keep it local (e.g. behind `tailscale serve`).
- Cookies are `SameSite=Strict`; mutating requests need the `x-rabid-web` header; WebSocket upgrades must be
  same-origin.
- The page ships a CSP of `script-src 'self'`, markdown HTML is escaped, and files served from disk are
  sandboxed and never rendered as documents, so model output or repository content cannot script the page.
- Reserved ports (8080, 8090, 8101, 37900) are refused.

## What the client covers

| area | how |
|---|---|
| Chat, streaming, thinking blocks | live `message_*` events; transcript re-read with `get_entries` |
| Tool calls | the same `<rabid-tool-view>` renderers as HTML session exports (diffs, bash, search, task…) |
| Slash commands | composer menu from `get_available_commands` (builtins, skills, MCP, custom), with subcommands |
| `!command` | RPC `bash`, recorded in the session |
| Steer / follow-up / interrupt | send mode while the agent is working (default follow-up); `Esc` then `Enter` steers the typed message into the running turn (`Esc` arms, a second `Esc` disarms; nothing is sent until `Enter`); queued-message chips with removal |
| Dialogs | `select`, `confirm`, `input`, `editor`, `ask` (multi-question), tool approvals, OAuth `open_url` |
| Models, thinking, fast/slow, compaction, queue modes | menu sheets (`set_model`, `set_thinking_level`, …) |
| Sessions | start in any directory, resume, switch, fork, branch tree, rename, compact, handoff, export HTML, stats |
| Sub-agents | status, transcripts (`get_subagent_messages`), steer, cancel |
| Todos, goal mode, `/btw` side questions, accounts (login/logout) | menu sheets |
| Images | attach photos/camera shots (downscaled in the browser to fit the 1 MiB RPC frame) |
| Files | browse, view, edit, upload, download, create folders, start a session in a folder |

Agent processes belong to the server, not to the tab: closing Firefox, locking the phone or losing Wi-Fi
does not interrupt a turn. The client reconnects on its own, re-reads state, and re-shows any approval or
question that was still pending.

## HTTP surface

| route | purpose |
|---|---|
| `GET /`, `/app.js`, `/app.css`, `/palette.css`, `/vendor/*` | static client (unauthenticated; contains no secrets) |
| `POST /api/login` `{token}` | sets the cookie |
| `GET/POST /api/workers`, `DELETE /api/workers/:id` | list / start (`cwd`, `resume`, `continue`, `model`, `approvalMode`, `args`) / kill agent processes |
| `GET /api/sessions?cwd=&limit=` | saved sessions |
| `GET /api/fs/list`, `/api/fs/text`, `/api/fs/raw`; `PUT /api/fs/raw`; `POST /api/fs/mkdir` | file access by absolute path |
| `WS /ws/:id` | frames are RPC frames; replayed notices carry `{"s": seq, "f": frame}`; server frames `web_hello`, `web_exit`, `web_error` |

Source: `packages/coding-agent/src/web/` (`server.ts`, `worker.ts`, `auth.ts`, `qr.ts`, `client/`).
