---
bump: patch
---

- Add K5 native `exhaust` assets writer and friction-signal ledger append (`runExhaust`) under `engine/src/commands/assets/` (`exhaust.ts`, `exhaust-reset.ts`, `exhaust-ledger.ts`, exported from `entry.ts`), reusing K2a `editAssetsTransaction` (lock K, 15 s fixed wait, no lending, no new env var), K2b `editProviderLines`/`admitAssetsMapping`, and W1 `appendLine` (`markWrite` on both writes). Defers cleanly before acquiring lock K on selection flags, `--idempotency-key`, capacity messages, `manual_reset`, sampled `windows`, non-UTC timezones, unported flags, admission/layout errors, and pre-open ledger errors (Part of `#618`).
