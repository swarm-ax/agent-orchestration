---
bump: patch
---

- Port B7a P7b (`#617`, `#1894`) to the TypeScript engine under `engine/src/commands/landing/` (`cap-recovery.ts` and `cap-replacement.ts`): conflict-confined `cap-update` recovery (cases a–f, accepting conflict-only rebase resolutions with one restricted cross-family final review while holding out-of-conflict edits in the same file as `close-and-redesign`, and requiring a clean full cross-family review to clear `UNEXECUTED`), plus `#1894` single-projection cross-family final-review replacement (cases 1–13, exhaustive transition table, locked claim serialization, and `DEFAULT_EMIT_REPLACEMENT = false` rollout gate keeping `replaces_worker_run` emission off until P10 cutover), with silent `Defer` before any write, lockfile, or output on unsupported shapes.
