---
bump: patch
---

- Port the post-cap correction cycle of `review-round --cap` to TypeScript in `engine/src/commands/review/cap-decide.ts` and `report-cap.ts` (part of `#617`, CRA `#1329` P2-1). The router does not use the port yet. With `post_cap_fix_review: once`, the cap now asks for the PR range when `--base` or `--head` is missing, and replays the cycle through a hook. A cycle with its final verdict goes on to the patch hold and the cap report. Without one, it prints the step the active slot needs next (`pending_correction`): the selection, the dispatch check, a rerun of land-check, or the record and land-check commands for the bound worker. The cycle's new slot is recorded first when the replay reserved one. The replay, the projection of its facts and the range implementer are hooks. As before, the port runs every hook and renders every line before its one row, so a step that defers writes and prints nothing, and one that would raise after the row defers before it.
