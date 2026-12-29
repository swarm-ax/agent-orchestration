---
bump: patch
---

- Native `scope` shares the `dispatch-check` item-relation predicate so unrelated item rows, legacy `#N` / store-metadata rows, and old unverified `select` / `dispatch-check` rows with `ref_shadow` are decided natively with Python parity (#618).
