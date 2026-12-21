---
bump: patch
---

- Gate `dual-engine-smell` behind opt-in `parityPairs` (default `[]`), exclude standard lockfiles/generated files and optional `generatedGlobs` from sieve heuristics, support `#`/`--`/`//`/`/* */` comment stripping without breaking Rust lifetimes, and allow custom `concurrencyLayers` keywords in `engine/src/review-pack/sieve.ts`.
- Emit `post_land_ci_delta` (transitioning to `final_pending`) when `state === "landed_review" && ciHygieneOnly`, and parameterize surgical and divergence thresholds on `ConvergenceInput`.
- Add threshold overrides and `allFiles` fallback to `engine/src/state-store/lineage.ts`, plus pure `computeDepsFingerprint` and `suggestSplitGroups` helpers in `engine/src/state-store/lineage-pack.ts`. Part of #1329.
