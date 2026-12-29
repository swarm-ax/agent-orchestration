---
bump: patch
---

- The engine answers `escalate` natively in more cases: with quota, pacing and pool-limit settings, custom escalation caps and findings thresholds, live cooldown notes, earlier escalations of the item, early handbacks and the review cap. A call that reaches the escalation cap still runs in Python, which records its friction signal (Part of #618).
