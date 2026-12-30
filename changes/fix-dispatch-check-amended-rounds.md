---
bump: patch
---

- `dispatch-check --final-review` now counts a round amended with `review-round --resolves` once in a corrected-candidate cycle, as Python does. Before, the native engine could refuse a valid final review with `restore the original spend receipt`, or accept one whose decision named an earlier turn.
