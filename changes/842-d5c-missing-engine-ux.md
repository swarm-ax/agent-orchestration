---
bump: patch
---

- **A missing signed engine fails closed with its cause (D5-c, #842):** `orch install` retries an unreachable GitHub once after 2 s, then prints one `note:` and one `action:` line that tell apart an unpublished engine, no network and a failed verification. No engine of another fingerprint runs in its place. A background install records `not_published`, retries after 5 minutes and prints nothing.
