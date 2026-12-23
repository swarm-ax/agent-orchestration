---
bump: patch
---

- `check` answers a clean run in TypeScript (`engine/src/commands/ops/check*.ts`, part of `#618`, AC-1): `ok: catalog and assets valid` for an assets file whose preferences repeat `assets.example.yaml` (booleans may differ) with plain providers, on a host with nothing to report. Every finding, warning and repair action stays in Python: the TypeScript handler defers to it.
