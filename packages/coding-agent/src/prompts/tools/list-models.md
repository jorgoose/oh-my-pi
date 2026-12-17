Lists exactly what you may pass as `model` on `task` items, eval `agent()` or `workpool()` right now.

Output:
- Whether `task.perCallModel` accepts `model` for task and eval calls.
- Approved models: each operator-configured role's model, your current model, and the selected agent's own model.
- The `task.perCallModelAllow` allowlist, when set.
- When the operator enabled `task.perCallModelCredentialed`: every credentialed chat model, one exact `provider/model-id` per line.

Pass one listed model as `model`; append `:level` for a thinking level. A model not listed here fails the spawn: pick a listed one, NEVER substitute another.
