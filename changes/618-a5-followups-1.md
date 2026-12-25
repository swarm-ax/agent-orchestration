---
bump: patch
---

- Unblock real-host native `followups` writes (Row A5 `followups-1`, Part of #618): update `<ledger>.gates.json` after `--done` and `--rekey` under the shared SQLite gate lock with pre-write defer guards, support `--done --entry`, `--rekey`, ambiguous-ref disambiguation commands, and active `harnesses` preference overlays with Python parity.
