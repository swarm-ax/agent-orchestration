---
bump: patch
---
- Add real Node `land-check` fact readers (`nodeReadJson`, `nodeCheckoutGit`, `missingTarget`, `nodeTargetReader`, `nodePreflightFacts`, `nodePolicyFacts`) and P6b/P7a/P8b review-stage adapters (`precheckEntries`, `defaultClosing`, `nodeReviewEvidence`, `nodeReviewApproval`, `nodeApprovedLanding`) via `engine/src/commands/landing/entry-p9b1.ts` (Part of #617).
- Enforce Check #62/#65 pre-lock write-guard defers in `precheckEntries` and close P8b follow-ups F1/F2 (`createRevalidatedChainState` callback and pre-lock merge-chain shape validation in `nodeApprovedLanding`).
