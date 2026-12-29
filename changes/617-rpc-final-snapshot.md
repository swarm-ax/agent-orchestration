---
bump: patch
---

- A JSON-RPC batch that only reads and then ends in `snapshot` runs in TypeScript instead of going to Python whole. It also works with `AO_ALLOW_PYTHON=0`, which used to refuse it (Part of #617, #3528).
