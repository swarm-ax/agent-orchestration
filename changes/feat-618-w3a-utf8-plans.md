---
bump: patch
---

- The TypeScript engine reads and writes plan files as strict UTF-8 (they were ASCII only), and `item` takes non-ASCII values, inside the admitted text set of `engine/src/host/text.ts`. `item`, `decide`, `pause`, `resume` and `plan close|reopen` now answer a non-ASCII plan where they already answered an ASCII one. Invalid UTF-8, a BOM, text outside the set, a non-UTF-8 locale or another output encoding still hand the command back before anything is written (part of `#618`).
