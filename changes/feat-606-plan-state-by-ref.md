---
bump: minor
---

- Add `#606` / `#492` live plan state queries: `plan lookup --file --ref`, critical-path `plan ready` / `item ready` ordering, configurable `preferences.plans.overlap` (`off` | `advisory` | `hold`), `plan sync` CAS projection with Markdown rollback (`preferences.plans.state: markdown`), and `item <plan> --by-ref <ref>`.
