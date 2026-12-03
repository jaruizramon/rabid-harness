<setup>
Reusable setup: write a script, run `%load <path>` in a standalone `code` cell. Quoted paths and `local://` work; source is not echoed. Definitions persist; edited files require another `%load`, or `%patch <path> [name ...]` to re-execute only the named top-level blocks (no names: only definitions whose source changed) and keep every other global.
{{#if py}}Missing Python dependency: `%pip install <distribution>` (e.g. `PIL` comes from `pillow`).{{/if}}
{{#if js}}Missing JS dependency: `%bun add <pkg>` installs into a managed per-project environment; `%environment project` selects project dependencies.{{#unless autoProvision}} Automatic provisioning disabled: use an existing environment or `%environment project`.{{/unless}}{{/if}}
Percent commands are standalone cells. Install preserves kernel state; retry only the failed step.
Long run: `hotreload(path)` returns a callable; call it each iteration to re-exec a changed hook file into the namespace (the last valid source is kept on a syntax or runtime error).
Live code: call `live_eval()` once per loop iteration; the `python_eval` `live` field queues a code string it executes and reports stdout, a trailing expression value, and any traceback.
</setup>
```
budget → {{#if py}}budget.total, budget.spent(), budget.remaining(){{/if}}{{#ifAll py js}}; JS: {{/ifAll}}{{#if js}}await budget.total(), await budget.spent(), await budget.remaining(){{/if}}. Ceiling +Nk advisory; +Nk! hard.
{{#if evalTools}}{{#if py}}@tool / tool(fn, name=None, description=None){{/if}}{{#ifAll py js}}; JS: {{/ifAll}}{{#if js}}tool(fn, { name?, description?, parameters? }){{/if}} → kernel-hosted tool{{#if py}} (schema inferred from type hints){{/if}}. Pass its name in task item `tools`{{#if spawns}}, `agent(tools=…)`, or `workpool(tools=…)`{{/if}}; `tool.defined()`, `tool.undefine(name)`.
{{/if}}```
