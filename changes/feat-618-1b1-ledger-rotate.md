---
bump: patch
---

- Rotate a full single-file ledger in the engine when `log` appends to it, at `preferences.ledger.rotate_bytes` or the 2 MiB default, under the writers' lock and with Python's archive names (`Part of #618`). `log` and the default `history` listing now read numbered archives, up to 32 MiB with the active file. Split layouts, rollups and unusual `rotate_bytes` values still run Python.
