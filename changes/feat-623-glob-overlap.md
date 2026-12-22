---
bump: minor
---

- Add the glob-overlap algebra for path leases (`#623`, PR 1): `engine/src/leases` decides soundly whether two path globs can match the same path, widening what it cannot model so a lease check never misses a conflict. Nothing calls it yet.
