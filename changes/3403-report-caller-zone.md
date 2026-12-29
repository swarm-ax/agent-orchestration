---
bump: patch
---

- Stamp native `report` rows in the caller's system time zone when the installed zone file provides the offset, and hand unsupported clocks to Python before recording.
