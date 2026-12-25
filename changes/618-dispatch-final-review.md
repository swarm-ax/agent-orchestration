---
bump: patch
---

- The engine now answers `dispatch-check --final-review --base B --head H [--repo-dir DIR]` when it claims the first final review that a `review-cap` decision pinned and `post_cap_fix_review` is off everywhere, writing the same rows as `orch.py`. A repository whose policy or preferences ever name `post_cap_fix_review`, `--observed`, an already bound slot and a moved range still run in Python (#618).
