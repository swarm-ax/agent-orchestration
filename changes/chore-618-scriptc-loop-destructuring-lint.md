---
bump: patch
---
- Guard the TypeScript engine against a scriptc release-build crash caused by nested loop-head destructuring paired with a helper that returns `never`.
