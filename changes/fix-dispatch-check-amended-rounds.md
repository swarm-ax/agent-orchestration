---
bump: patch
---

- `dispatch-check --final-review` now counts a round amended with `review-round --resolves` once in a corrected-candidate cycle, as Python does. Before, the native engine could refuse a valid final review with `restore the original spend receipt`, or accept one whose decision named an earlier turn.
- A final review whose rounds or `review-cap` rows mix encoded (`%2D`) and legacy turn spellings is now answered by Python, which folds both kinds of rows together. Fully exact histories stay native.
