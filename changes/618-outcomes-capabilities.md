---
bump: patch
---

- Add the pure shared capability-evidence and `BettingSREDetector` module (`engine/src/outcomes/capabilities.ts` and `engine/src/outcomes/betting-detector.ts`) with Python `orch_capabilities.py` / `orch_sequential.py` parity, exporting `isCapabilityEvidenceRow`, `capabilityState`, `quarantines`, `selectCapabilityAdvisory`, and `probeCapabilityLines` for `select` and `probe --capabilities` (Part of `#618`).
