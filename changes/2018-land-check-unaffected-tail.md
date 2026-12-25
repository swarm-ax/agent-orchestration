---
bump: patch
---
- Harden `store._unaffected(..., validate=True)` with bounded `[offset, after_size)` reads, strict UTF-8/JSON-object validation, `\n`/`\r` checks, `fstat` race verification, and a 256 KiB bound.
- Add `tail_invalidates` in `orch_identity_admission.py`, `LedgerSnapshot.advance_if_unaffected`, and delta-aware `refresh_locked_scope`, and preload `land-check` snapshots outside `reviews.lock.sqlite` while releasing the lock before reloading on relevant writes.
