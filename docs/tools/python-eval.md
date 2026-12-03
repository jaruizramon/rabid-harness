# python_eval

> One persistent Python console: type snippets into the live process, steer a running loop with `live`, and re-execute one edited block.

> **Notice:** A call returning does not close the browser or clear the namespace. Do not park a cell (`sleep(999)`, `while True`) to keep objects alive — the kernel keeps the variables. Each `code` is the next line typed into the same interpreter; `live` is the same input while a loop is running.

## Source
- Tool: `packages/coding-agent/src/tools/python-eval.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/python-eval.md`
- Kernel magic: `%patch` in `packages/coding-agent/src/eval/py/runner.py` (`docs/python-repl.md#magics`)
- Execution, streaming, backgrounding, artifacts: delegated to `eval` (`packages/coding-agent/src/tools/eval.ts`)
- Python kernel: `packages/coding-agent/src/eval/py/`

## Console model

`code` is typed into a persistent console, not run as a new program. The interpreter keeps `driver`, the current page, `results`, and every other global across calls, so the iteration loop is:

```python
driver = webdriver.Chrome(); driver.get(url)   # call 1: returns, browser stays
html = driver.page_source                       # call 2: same driver
print(html[:2000])                              # inspect
SEL = "a[href*='/Empleos/Detail']"              # fix the selector
print([a.text for a in driver.find_elements(By.CSS_SELECTOR, SEL)][:5])
```

A parked cell (`time.sleep(999)`, `while True`) does not keep the browser open — it only blocks the console and, past the 3 s grace, becomes a background job. `stop` ends that job but keeps the console; its reply lists the surviving names, and the agent continues from them instead of re-creating the driver.

## Inputs

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `file` | `string` | No | Python file to load or patch, resolved like `read` (cwd-relative, `~`, internal URLs). |
| `names` | `string[]` | No | Top-level blocks to re-execute. Omit to re-execute only definitions whose source changed since the previous call. |
| `load` | `boolean` | No | Execute the whole file top to bottom (including its `__main__` guard) instead of patching. |
| `code` | `string` | No | Python typed into the persistent console (or appended after the file step). Queues behind a live run. |
| `live` | `string` | No | Code string executed by the running loop; returns stdout, a trailing expression value, or the traceback. |
| `wait` | `number` | No | Seconds to wait for the loop to consume `live` (default 30, 1–300). |
| `set` | `object` | No | Globals written into the live namespace while a run continues (JSON values, at most 32 keys). |
| `get` | `string[]` | No | Globals read as JSON while a run continues (at most 32 names). |
| `stop` | `boolean` | No | Cancel the backgrounded run started by this tool. |
| `reset` | `boolean` | No | Restart the Python kernel first (clears all state). |
| `timeout` | `number` | No | Cell deadline in seconds; `0` disables it (same policy as `eval`). |
| `title` | `string` | No | Short transcript label. |

At least one of `file`, `code`, `live`, `set`, `get`, `stop`, or `reset: true` is required. `load` and `names` require `file` and are mutually exclusive. Live-control calls (`live`/`set`/`get`/`stop`) cannot also load, patch, reset, or run code, and accept one operation per call.

## Start, steer, stop

```json
{"file":"crawler.py","load":true}
{"live":"print(results[-1])"}
{"live":"PARSE = fixed_parse"}
{"get":["results","page"]}
{"stop":true}
```

- The first call **auto-backgrounds after 3 s** even when `eval.autoBackground.enabled` is off, so a crawl returns a job id instead of pinning the turn. The job's output streams under `proc://<jobId>`; the cell keeps running.
- `live` is the code channel. The tool writes the string to `__omp_live_request__` and polls `__omp_live_result__`; the loop consumes it at `live_eval()`, executes it in its own namespace (`<agent>` filename), and publishes stdout, the value of a trailing expression, and any traceback. The call returns as soon as the loop applies the code, so the agent can reason on the real output and send the next edit — the edit applies between iterations, no restart and no cell queued behind the run.
- `set`/`get` are the value channel: kernel **control frames** handled on the stdin reader thread, not cells, so they are answered while the loop is executing. Dict assignment is atomic under the GIL; the loop sees old or new, never a torn value.
- The loop must call `live_eval()` each iteration, and re-read any value it wants updated:

```python
PAGE = "…?p=1"
results = []
while PAGE:
    live_eval()                  # execute the agent's queued code string, if any
    page = PAGE                  # re-read the injected value every iteration
    results.extend(parse(fetch(page)))
    PAGE = next_link(page)
```

- Injected code runs on the loop's thread between iterations. Long or blocking code delays the crawl; the tool gives up after `wait` seconds and clears the queued request so it cannot fire late.

- Accepted progress is whatever the loop keeps in `results`. The agent `get`s it (`{"get":["results"]}`), prunes an invalid tail with a `set`-driven rule (`set` a `DROP` index the loop honors) or after `stop`, and continues; the accepted prefix never leaves the process.
- `stop` cancels the job (SIGINT to the cell) and leaves the kernel and its variables intact. Its reply lists the surviving user globals (`console keeps: driver, html, …`), so the next `code` continues from them instead of re-creating the browser.
- `code`, `file`, and `names` are all cells: they queue behind a live run. Use `live`/`set`/`get` while it runs; `stop` first to patch the file, then restart the loop with `code`.
- Windows reads requests serially (`_serve_windows`), so control frames apply only between cells; the POSIX reader thread is what makes mid-loop control possible.

## Hot-patch workflow

1. `{"file":"crawler.py","load":true}` — first run. The file executes once in the kernel; its module globals (`results`, sessions, caches) live on.
2. The run raises in `parse`. The kernel stays alive; the traceback points at `crawler.py` lines.
3. Edit `parse` on disk.
4. `{"file":"crawler.py"}` — re-executes only `parse` (the only definition whose source changed) and reports it. `results`, open connections, and module-level state are untouched.
5. `{"file":"crawler.py","names":["parse"],"code":"resume()"}` — name the block explicitly (for example when its source is unchanged but a dependency changed) and continue.

## Hook file (runs outside the kernel)

For a plain `python crawler.py` started under `bash` (no kernel, no `set` frames), or when you prefer editing a file to changing a value, poll a hook file. In the kernel, `hotreload(path)` makes that one line:

```python
hook = hotreload("/dev/shm/crawler_hook.py")
while pending := next_batch():
    hook()                      # applies an edited parse() between batches
    results.extend(parse(pending))
```

It re-executes the hook only when its bytes change, prints `hotreload: applied hook.py` on success, and keeps the last valid source when an edit is broken — the crawl keeps running. Accepted progress lives in the loop's own variables (`results`), so the agent prunes an invalid tail and the next batch continues from the same kernel. A plain `python crawler.py` started under `bash` cannot use the prelude helper; there, `compile(...)` + `exec(..., globals())` with the same last-valid guard is the equivalent.

## Patch semantics

- Selectable blocks are top-level `def`, `async def`, `class`, assignments, and imports; the last definition of a name wins, as in sequential module execution.
- Selected blocks execute in file order with the file's filename and line numbers, so tracebacks point into the real file. `__file__` and `sys.path` follow the patched file.
- A nameless patch auto-selects only `def`/`class` blocks. Assignments are excluded because re-running `conn = connect()` or `data = load()` may be expensive or re-entrant; name them explicitly when intended.
- Re-executing a definition rebinds the global. Existing references to the previous function object (callbacks already registered, running loop frames) keep the old code — the same limitation as `importlib.reload`.
- Unknown names raise a one-line `PatchError` listing the file's available top-level names; the kernel and its state survive.
- The kernel is shared with `eval` (`language: "py"`): variables defined in either are visible in both.
