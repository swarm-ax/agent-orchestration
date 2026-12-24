---
bump: patch
---

- The engine's `check` now answers on a host that sets `tier_floors`, `models.avoid`, `approved_emergency` or `retro.upstream_auto`, and whose `catalog.local.yaml` writes scores as integral decimals. It prints Python's warnings for avoided models the catalog does not know and for approvals of unlisted providers, and names the reason when it defers on a local catalog the catalog rules reject (#617, #618).
