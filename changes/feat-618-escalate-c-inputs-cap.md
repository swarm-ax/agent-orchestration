---
bump: patch
---

- Native escalation validates role inputs, derives blocking findings from local review history, and records a friction signal when the item reaches its escalation cap. Approved routes retain the offer spelling and check configured pools and reviewer independence (Part of #618).
- Preserve ignored role-input notes on every handled escalation answer, including capacity waits and calls with no higher non-emergency rung.
