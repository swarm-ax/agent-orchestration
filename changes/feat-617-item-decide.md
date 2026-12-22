---
bump: patch
---

- Add native TypeScript mutations with full differential parity in `engine/src/commands/plans/` (`runPlansItem` and `runPlansDecide`, exported from `entry.ts`, `Part of #617`): `item` updates existing rows (`--state`, `--note`, `--ref`, `--no-needs-owner`, `--now`) and prints the exact `item:`, `owner decision:`, and `action:` lines; `decide` records owner decisions (appending the `Decisions` column when missing), transitions `needs-owner` to `blocked`, emits `orch:unblocked` when clearing an owner question on a non-blocked row, and routes `message:`/`action:` byte for byte against `orch.py`. Everything outside that scope (including `--ref` URLs with `://`, `--new`, `--after`, `--needs-owner`, `--thread*`, `--reject`, `--reuse`, `TZ` mismatch, missing `python3`, symlinks, FIFOs, and state that records gate holds or advisories) defers fail-closed before any lockfile or write.
