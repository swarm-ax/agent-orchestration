---
bump: patch
---

- Deduplicate the TypeScript command helpers behind `engine/src/commands/shared/` (`result.ts`, `argv.ts`, `sandbox.ts`), used by the ledger, retro and ops command ports: one `handled`/`defer` result type with its guard, one strict `--flag value` reader parameterised by per-command text rules, the `ENOENT`-only absence probe and the assets/ledger sandbox check, and the argparse usage-error text. No behaviour change: the differential process tests against `orch.py` still pass unchanged (part of `#617`).
