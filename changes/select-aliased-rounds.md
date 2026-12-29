---
bump: patch
---

- `select` now counts the review rounds of a pull request natively when they were recorded under another spelling of it (its URL or `github.com/owner/repo#N`), with the same advisory, review cap and `ref_shadow` mark as Python, instead of handing off `"other rows name the pull request"`.
