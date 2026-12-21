---
bump: patch
---

- `orch.py operator-turn status|acquire|renew|verify|release|break` adds an opt-in operator turn for any shared resource (`#607`). A tokenized TTL lease refuses a second holder with exit 3 and the holder's owner, operation and expiry. Only a SHA-256 of the token is stored, `break` needs an audited reason, and `--fingerprint` reports drift. No OS lock is held between calls, and normal tasks pay nothing.
