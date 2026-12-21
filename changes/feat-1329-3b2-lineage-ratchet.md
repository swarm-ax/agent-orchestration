---
bump: minor
---

- Add pure-Git PR lineage metrics, sibling-and-base dependency fingerprinting, monolith split guard, certified blob carry-over (`orch_review_lineage.py`), and `v2+` Scope Ratchet projection in `orch_review_adjudicate.py` while keeping hard blocking classes unchanged and degrading cleanly under `AO_NO_DAEMON=1` / `AO_ENGINE=python` (Part of #1329).
