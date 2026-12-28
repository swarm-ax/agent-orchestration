---
bump: patch
---

- `dispatch-check` shares a 30 s lock wait across retries. On timeout it exits 1 with a retry action and writes nothing. Only three conflicts on the same pull request with less than 5 s of waiting allow a final check of cached evidence under the lock (#618).
