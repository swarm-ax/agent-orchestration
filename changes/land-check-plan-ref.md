---
bump: patch
---

- Add `land-check --plan-ref LABEL`: with a live `--adapter`, land a change on the reviews recorded under its local plan label when the reviewed base and head match the live change exactly. A wrong, ambiguous or outdated label holds.
- Name the runnable `land-check --plan-ref` command when a reviewed local plan overlaps the change.
- Carry the plan's whole review history to its change, so a `close-and-redesign` or `ask` cap decision or an open finding on an earlier base still blocks.
