# list_models

> List the models subagents can be spawned on: what may be passed as a per-call `model` right now.

## Source

- Entry: `packages/coding-agent/src/tools/list-models.ts`
- Model-facing prompt: `packages/coding-agent/src/prompts/tools/list-models.md`
- Grant rules: `packages/coding-agent/src/task/model-approval.ts`
- Registration: `packages/coding-agent/src/tools/builtin-names.ts`, `packages/coding-agent/src/tools/registry.ts`

## Inputs

| Field    | Type     | Required | Description                                                                                                          |
| -------- | -------- | -------- | -------------------------------------------------------------------------------------------------------------------- |
| `filter` | `string` | No       | Case-insensitive substring of each credentialed model's `provider/id[@upstream]`; the approved list is not filtered. |

The tool is on by default for sessions that can use `task`. Metadata: `approval = "read"`, `loadMode = "discoverable"`; with `tools.commands` on it is mounted as a `bash` tool command.

## Outputs

The tool waits for pending model discovery, then returns one text block:

1. `Per-call model: task <on|off>, eval <on|off> (task.perCallModel: <value>)`. When neither surface is on, the next line says an operator enables it with `task.perCallModel: on` (or `eval`) in the user config (`~/.omp/agent/config.yml`); project settings cannot.
2. `Approved models:`: one line per approved role model as the task/eval descriptions advertise it (`<selector> (<role> role)`), your current model (`<selector> (your current model)`) unless the allowlist withholds it, and `the selected agent's own model (bundled or user-level agents)`.
3. `Allowlist (task.perCallModelAllow): …` when the allowlist is set.
4. With `task.perCallModelCredentialed` on: `Credentialed models (task.perCallModelCredentialed):` and one exact `provider/id[@upstream]` per line, after the narrowing described in [Per-call `model`](../task-agent-discovery.md#per-call-model) (only your own provider under `models.offline`), then `filter`; `(none)` when nothing matches. With it off, a line says other credentialed models are not approved and that an operator can set `task.perCallModelCredentialed: true` in the user config to approve any chat model with credentials (project settings cannot).

`details` carries `perCallModel` (`{ task, eval }`), `roles` (`{ role, patterns }[]`), `parentModel` (when advertised), `allowlist`, `credentialed`, `models` (the listed credentialed selectors, after `filter`), `total` (before `filter`) and `filter`.

## Usage

Pass a listed model (optional `:level`) as the `model` of a [task](task.md) item or an eval `agent()` / `workpool()` call. A model that is not approved or not available fails the spawn with an error naming it and the reason; it never runs on another model, including your own.
