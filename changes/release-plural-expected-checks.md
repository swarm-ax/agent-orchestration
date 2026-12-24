---
bump: patch
---

- `release --publish` waits like it does for a pending check when GitHub answers "Pull request N of M required status checks are expected." (several checks not yet reported), as it already did for the singular "Required status check ... is expected". Any other enqueue error still stops the release.
