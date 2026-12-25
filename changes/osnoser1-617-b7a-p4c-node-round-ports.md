---
bump: patch
---

- Add `nodeRoundPorts`, `nodeRecordPorts`, `nodeGatePorts`, `nowIso`, `reportStorePossible`, `nodeTarget`, and `nodeCapHooks` (re-exported via `engine/src/commands/review/entry-p4c.ts`) over `gate-state.ts`, `reviewed-range.ts`, `round-lineage.ts`, `round-policy.ts`, `round-options.ts`, `round-commands.ts`, `round-ref.ts`, `checkout-identity.ts`, `ref-rows.ts`, `review-context.ts`, and `turn-hooks.ts` (Part of `#617`).
- Use retired identity fixed values (`admissionHold`, `admit`, `shadowMatch`, `unresolvedSlot`, `observe`, `selection.identity`) and silent pre-write `Defer` guards for `--adjudicate`, dirty first-round manifests, `--merge-from`, `--cap`, `--close-and-redesign`, `--resolves` (non-self), `--idempotency-key`, `--forge-state`, `--land`, `--brief`, and `--text-only`, with `nodeGatePorts.append` converting `Defer`/`Deferral` to `AppendFailed` so post-write gate failures warn instead of deferring.
- Keep `engine/src/commands/review/entry.ts`, `engine/knip.json`, `router.ts`, `stages.ts`, `FORMS`, and `PORTED_COMMANDS` unchanged; router and `wire-node` activation is deferred to P10.
