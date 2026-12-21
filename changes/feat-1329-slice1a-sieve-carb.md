---
bump: minor
---

- Extend Pre-Review Sieve v2 (`engine/src/review-pack/sieve.ts`) with optional mechanical failure blocker fields (`ciFailures`, `lintFailures`, `workflowFailures`) and pure heuristic warnings (`size-budget`, `dual-engine-smell`, `multi-layer-concurrency-smell`).
- Add pure `scriptc`-compatible convergent review budget state machine (`engine/src/review-budget/convergence.ts`) with exhaustive transition table, 0-cost hygiene deltas, verified clean `r3` delta handling, 2-round divergence circuit-breaker, and bounded surgical fix slot rules. Part of #1329.
