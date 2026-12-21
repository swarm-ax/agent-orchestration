---
bump: minor
---

- Add state-store v4 schema (`pr_lineage` and `certified_blobs` tables) with atomic `v1/v2/v3 -> v4` migration, deterministic Jaccard + linked-issue PR lineage inference with simplification reset, `v3+` unsplit monolith guard (`lineage-split-required`), and exact blob/deps carry-over certification (Part of #1329).
