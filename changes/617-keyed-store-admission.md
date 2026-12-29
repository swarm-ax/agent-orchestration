---
bump: patch
---

- Native keyed calls (`--idempotency-key` over `--rpc`, `pipe`, the daemon and MCP) read the receipt store before they create, open or lock anything. They refuse, or leave the call to Python, where Python refuses, instead of running the command and answering success (Part of #617, #3565).
