---
bump: patch
---

- Port B7a P8a `land-check` compositor (`landCheckCmd`, `checkLanding`, `reviewEvidenceWithCap`, `decideReviews`, `revalidateLedgerDecision`, `checkedReviews`, `landOneCall`, `projectLanding`, `validReminder`, `runIsolatedAdvisories`, `formatReminders`) via `engine/src/commands/landing/entry-p8.ts` with silent `Defer` on `--plan`, and replace `deferRevalidation` with real 8-pass locked `recheckLedger` revalidation so new ledger findings written before merge still hold landing (Architect #52 point 3; Part of `#617`).
