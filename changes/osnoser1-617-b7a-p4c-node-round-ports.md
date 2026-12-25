---
bump: patch
---

# B7a P4c: Real Node ports for review-round

- Add `nodeRoundPorts`, `nodeRecordPorts`, `nodeGatePorts`, `nowIso`, `reportStorePossible`, `nodeTarget`, `nodePatchId`, and `nodeCapHooks` over `gate-state.ts`, `reviewed-range.ts`, `round-lineage.ts`, `round-policy.ts`, `round-options.ts`, `round-commands.ts`, `round-ref.ts`, `checkout-identity.ts`, `ref-rows.ts`, `review-context.ts`, and `turn-hooks.ts` (Part of `#617`).
- Use retired identity fixed values (`admissionHold`, `admit`, `shadowMatch`, `unresolvedSlot`, `observe`, `selection.identity`) and silent pre-write `Defer` guards for `--adjudicate`, dirty first-round manifests, `--merge-from`, `--cap`, `--close-and-redesign`, `--resolves` (non-self), `--idempotency-key`, `--forge-state`, `--land`, `--brief`, and `--text-only`.
- Wire `wire-node.ts` to try `parseReviewRound` + `runReviewRound` with `nodeRoundPorts`, falling back silently to `followRound` on `Defer` (keeping `router.ts`, `stages.ts`, `FORMS`, and `PORTED_COMMANDS` unchanged until P10).
