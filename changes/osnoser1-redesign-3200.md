---
bump: patch
---

- Report non-iterable follow-ups, invalid calibration model IDs, invalid cooldown configuration and overflowing calibration preferences with native `error:` and `action:` lines. `select --surface-rule stacked` and `--ui --prefer-family` now answer natively, with Python's exit codes, when every offer is gated or missing from the catalog, and refuse unreadable follow-ups only when they have an offer to dispatch.
