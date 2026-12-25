---
bump: patch
---

- The engine now answers `dispatch-check` `ok` verdicts for `implementer` receipts on pull-request and plain local refs (`safeRef`), taking the `.retro.lock.sqlite` lock beside `.reviews.lock.sqlite` and deferring whenever a matching retro reservation or `dispatch-hold` exists; telemetry rows (`usage`, `quota-sample`) no longer trigger false identity deferrals in `scanItem`. Final-review implementer calls, retro reservations, `--observed`/`--resumed`, and conflicting same-repository identity rows still run in Python (Part of `#618`).
