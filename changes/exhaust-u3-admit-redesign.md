---
bump: patch
---

- Redesign `exhaust` / `admit.ts` U3 parity (#3235): apply the active harness overlay before classifying capacity messages or layout rules, validate duplicate canonical provider IDs before flow-style rewrite advice with Python `repr()` quoting, convert empty `providers: []` natively, and compare pre-lock vs under-lock harness/ledger overlay state instead of unconditionally deferring whenever `harnesses:` is present.
