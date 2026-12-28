---
bump: patch
---

- With `AO_ENGINE_FINGERPRINT` set, `scripts/orch install` also downloads and verifies the Node bundle of the signed engine, and hosts without a published binary install that bundle alone. Without a network, a first install names the command to rerun and leaves no partial file or record.
- Fix a syntax error that stopped `scripts/orch` on macOS, whose `sh` is bash 3.2.
