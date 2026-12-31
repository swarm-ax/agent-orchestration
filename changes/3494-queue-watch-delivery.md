---
bump: patch
---

- Enable opt-in T3 queue-watch notices with question safety and send retries. When T3 delivery is active, the service finishes any in-progress send and exits successfully on skill updates so its supervisor can restart it.
