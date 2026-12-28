---
bump: patch
---

- Add `land-check --plan-ref LABEL`: with a live `--adapter`, land a change on the reviews recorded under its local plan label when the reviewed base and head match the live change exactly. A wrong, ambiguous or outdated label holds.
- Name the runnable `land-check --plan-ref` command when a reviewed local plan overlaps the change.
- Keep a plan's `close-and-redesign` or `ask` cap decision blocking when the plan's reviews transfer to its change.
