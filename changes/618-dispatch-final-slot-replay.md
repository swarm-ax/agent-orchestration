---
bump: patch
---

- Native final-review dispatch replays proven legacy bindings and accepts a selection receipt whose cap slot already names that turn. Correction dispatch checks binding ownership in the replayed cycle, including when older rows have been superseded (Part of #618).
