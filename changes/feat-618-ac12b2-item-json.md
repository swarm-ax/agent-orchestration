---
bump: patch
---

- `item <plan> <id> ... --json` on an update (a field change or `--new`) runs in TypeScript (`engine/src/commands/plans/`, part of `#618`, AC-12b2): the schema-1 page with the row's `id`, `title`, `state`, `threads` and owner `decisions`, and the same page as an `ok: false` refusal for the existing `action:` refusals. `--json` without a change (a read of the row), a Thread harnesses column and pages past the byte budget still defer to Python.
