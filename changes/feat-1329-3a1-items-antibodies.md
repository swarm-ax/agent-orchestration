---
bump: patch
---

- Mirror the structured `ITEMS:` line in the Python reviewer report contract (`review_report_contract`) and wire read-only `path_antibodies` projection into `orch_brief_bridge.compile_payload` with graceful degradation under `AO_NO_DAEMON=1` and `AO_ENGINE=python` (Part of #1329).
