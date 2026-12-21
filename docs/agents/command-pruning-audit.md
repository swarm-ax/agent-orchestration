# Command pruning audit

Read-only audit of the 45 subcommands in `_COMMAND_HANDLERS`
(`skills/agent-orchestration/scripts/orch_core.py`), for the TypeScript port
(#617 slice 0a). It sets the port order and lists consolidation candidates. It
retires nothing: each retirement needs its own issue and deprecation path.

## Method

- **Ledger.** All ledger records with an `event` field, from the live ledger
  and its five archives: 319,114 records, 2026-11-20 to 2026-12-21. Each event
  type is attributed to the command that writes it; `gate` records go to their
  `gate` field. A writer shared by several commands is noted.
- **Calls.** `orch.py <command>` invocations in the shell tool calls of the
  maintainer's local harness transcripts over the same window: two harness
  families, 2,376 and 652 session files.
- `orch.py history --gates` covers the gate holds behind the `gate` counts.

Limits: one maintainer and host, a ~30-day window. Most commands write no
ledger event. Call counts miss harness hooks, MCP tools, wrapper scripts and
variable-held paths, so `hook`, `handback` and `launch` are undercounted. Loops
and retries inflate `item`. Treat counts as an order of magnitude, not a rate.

## Buckets

- **A**: the 13 high-traffic slots set by the port plan (`check` and `probe`
  share one). They are ported first.
- **B**: the operational mid-tail, ported after A.
- **C**: consolidation or retirement candidates: low-traffic or legacy commands
  and the commands behind the bridge and compat modules.

| Command | Bucket | Ledger events | Calls | TS kernel to reuse (`engine/src`) | Note |
| --- | --- | ---: | ---: | --- | --- |
| item | A | 3 (`gate` item-dispatch) | 6,009 | `plan-catalog/` | Highest call count, inflated by per-row loops |
| select | A | 3,042 `select` (+2,661 `select-receipt`) | 1,943 | `selection/`, `routing/`, `decision-projection/` | |
| review-round | A | 2,347 `review-round`, 279 `review-cap`, 1,411 `gate` | 1,903 | `review-budget/`, `review-pack/`, `reviews.ts`, `review-projection.ts` | |
| log | A | none | 1,219 | `index-store/`, `projection/` | Appends notes; no own event type |
| land-check | A | 968 `gate`, 66 `merge-review-chain` | 649 | `singleflight/`, `state-store/` (gates) | |
| dispatch-check | A | 2,417 `dispatch-check` | 595 | `state-store/` (gates, slots) | |
| board | A | 2 `board-nudge` | 366 | `plan-catalog/`, `encode-page.ts` | Board page framing is already TS |
| check | A | none | 280 | `check-runtime` (tooling only) | Shares slot with `probe` |
| probe | A | 1,081 `quota-sample` | 244 | `wakeup/` (ambient probe) | Shares slot with `check` |
| scope | A | 386 `implementation` | 87 | none | |
| handback | A | 1,378 `complete` | 15 | `receipt.ts`, `receipt-head.ts` | Mostly called by harness tooling |
| launch | A | none | 11 | `brief.ts`, `session-ctx/` | Mostly called by harness tooling |
| tick | A | 1 `stalled-tick` | 3 | `wakeup/` | Low direct traffic; kept in A by plan |
| plan | A | none | 2 | `plan-catalog/` | Low direct traffic; kept in A by plan |
| escalate | B | 208 `escalate` | 253 | none | Promotion candidate (traffic at A level) |
| retro-check | B | 170 `filing`, 51 `retro`, 24 `retro-upstream`, 28 dispatch | 174 | none | Promotion candidate |
| exhaust | B | none | 149 | none | |
| policy | B | none | 97 | `rule-cards/` | |
| plan-check | B | none | 74 | `plan-catalog/` (ready, pauses) | |
| followups | B | none | 47 | none | |
| classify | B | none | 31 | `routing/` | |
| failure | B | part of 1,076 `friction` | 31 | none | `friction` also has other writers |
| backlog | B | none | 26 | none | |
| history | B | none | 24 | `decision-projection/`, `replay/`, `projection/` | Read-only |
| defer | B | 16 `gate` | 21 | `state-store/` (gates) | |
| status | B | none | 18 | `decision-projection/` | Read-only |
| worktrees | B | none | 18 | none | |
| ledger-check | B | none | 16 | `index-store/`, `projection/` | Read-only |
| pause | B | none | 14 | `plan-catalog/` (pauses) | |
| usage | B | 301,282 `usage` | 12 | `state-store/` (rollups) | Events come from automated imports |
| operator-turn | B | none | 10 | none | New command; recheck after one release |
| hook | B | none | 3 | `main.ts` (`hook probe`), `lifecycle-hook-cli.ts` | Runs on every hooked tool call; already native |
| report | B | 50 `report` | 2 | `decision-projection/` | |
| resume | C | none | 0 | `plan-catalog/` (pauses) | Same handler as `pause`; fold into a `pause` flag |
| snapshot | C | none | 0 | none | No observed use |
| surface | C | none | 0 | none | No observed use |
| export-sessions | C | none | 5 | none | Harness-specific export; consider folding into `usage` |
| decide | C | none | 4 | none | |
| correct-identity | C | none | 4 | none | Repair tool; keep Python-only |
| prod-check | C | none | 4 | none | |
| severity | C | none | 3 | none | |
| runtime-evidence | C | none | 3 | none | |
| schedule-codex | C | none | 2 | none | Provider-specific; candidate for a generic scheduler |
| digest | C | none | 2 | `receipt-digest.ts` | Bridge module (`orch_receipt_bridge`) |
| rebalance | C | none | 2 | none | |

## Bridge and compat modules

`orch_core_compat.py` (673 lines) re-exports domain bindings into the core
namespace. `orch_brief_bridge.py` (255) feeds `launch` to the TS brief
compiler, and `orch_receipt_bridge.py` (214) wires the TS receipt engine into
`handback` and `digest`.
Delete them when their callers are ported, not before: removing them now would
break the Python rollback path.

## Next steps

- Port bucket A in the order above, one slice PR per command group, each
  adding its commands to `PORTED_COMMANDS` in `engine/src/slice-router/`.
- Before porting `escalate` and `retro-check`, decide whether to promote them
  to A.
- Bucket C: open one consolidation issue per row with a call-site check and a
  one-release deprecation warning; never retire a command from this table
  alone.
- Rerun the audit with a longer window and harness hook logs before any
  retirement.
