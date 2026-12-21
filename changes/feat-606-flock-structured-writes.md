---
bump: minor
---

- Add `preferences.plans.state` (`markdown | structured`, default `markdown`). With `structured`, every `orch.py` plan write (`item`, `item lifecycle`, `item sync --apply`, `--dispatch`, `decide`, `pause`, `plan close` and `plan reopen`) commits through `<plan>.catalog.sqlite` using the TypeScript engine from a prepared checkout or `ORCH_BIN` (a path or a bare name on `PATH`). An Items table edited outside `orch` is kept and reported, a plan in Markdown rollback refuses writes until `plan sync --file <plan.md> --resume-structured`, and `markdown` never reads the catalog (part of `#606`, `#1296`).
- Add `plan sync --file <plan.md> [--rollback | --resume-structured] [--json]` to the TypeScript CLI. It exits `2` when the catalog defers, including diverged tables and malformed `orch:items` markers when rollback is already active. TypeScript catalog writes now take the same kernel `flock` on `<plan>.items.lock` as the Python writers, so the kernel releases it when a writer is killed (part of `#606`, `#1296`).
