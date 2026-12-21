---
bump: patch
---

- Document `preferences.plans.state` and `plan sync --file <plan.md> [--rollback | --resume-structured]` recovery in the README, and add a process test that races prose editors, item writers and `plan sync` reconcilers on one structured plan, checks Markdown/catalog render parity (Unicode, pipes, custom columns, omnibus refs, blank cells, CRLF/LF, hand edits, pause and close markers) and runs the rollback and resume lifecycle (closes `#606`).
