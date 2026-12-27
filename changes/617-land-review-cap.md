---
bump: patch
---

- Decide review caps natively in `land-check`: a reached limit, a recorded cap decision and a final review of the landing range. Landings inside the post-cap correction cycle still use Python.
- Leave a landing to Python when any ledger row has a label or stored item identity that names the pull request without verifying it. The check runs before the reviews lock and does not depend on the event.
