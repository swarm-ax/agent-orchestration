---
bump: patch
---
- Verify the read journal on the serialized `dispatch-check` retry when the selection is already bound, so a change made during that attempt is never admitted (Part of #618).
