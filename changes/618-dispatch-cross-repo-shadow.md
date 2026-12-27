---
bump: patch
---
- Handle cross-repository dispatch shadows that inspect Git objects by rebuilding the decision under the reviews lock, preserving Python parity when object reads cannot be journaled (Part of #618).
