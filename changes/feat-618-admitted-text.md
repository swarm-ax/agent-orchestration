---
bump: patch
---

- The TypeScript engine now reads plans reached through links (`pause`, `resume`, `plan reopen`, `plan close`, `item`, `decide`), and answers `pause`, `resume` and `plan reopen` on a host with an assets file and `decide` over assets with text beyond ASCII (part of `#618`).
