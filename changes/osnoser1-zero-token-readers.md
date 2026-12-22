---
bump: patch
---

- Zero-token supervision, slice 2a (`#612`): the engine reads Markdown plans (`Owner thread`, pause holds, Items rows) and validates conversation snapshots the way `orch.py tick --plans-dir --snapshot` does, so the deterministic evaluator can run without an LLM-built input; recorded Python ticks replay through real plan files with zero diff. The supervision kernel now compiles fully static with no native divergences. No command uses it yet, so behaviour is unchanged.
