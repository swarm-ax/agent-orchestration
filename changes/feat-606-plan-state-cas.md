---
bump: minor
---

- Add `skills/agent-orchestration/scripts/orch_plan_state.py` implementing `<slug>.state.json` machine-owned plan state with lazy idempotent import, `.md.bak` backup, render parity checks, CAS-safe Markdown rendering bounded by `orch:items:start` / `orch:items:end` HTML markers, manual-edit warnings inside markers, `#492` by-ref lookup (`resolve_item_by_ref`), critical-path `ready` ordering, and configurable advisory path overlap detection.
- Wire `preferences.plans.state` (default `markdown` rollback; override `json`) into `orch_plans.py` and `orch_item.py`, parity reporting into `_plan_check`, and critical-path ordering into `orch_item_dispatch._ready_items` without touching frozen sibling-PR files (`orch_cli.py`, `orch_assets.py`, `orch_core.py`, etc.).
