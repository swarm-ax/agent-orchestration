---
bump: patch
---

- `orch board` now adds one `stderr` line about the native engine install (`note: native engine <status>: engine=… reason=… version=… target=…`) after a successful report, only when `<cache>/native.health.json` is a valid record (`Part of #618`). Without a record the output is unchanged.
