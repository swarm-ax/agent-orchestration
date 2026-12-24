---
bump: patch
---

- The TypeScript engine now answers more `item` calls without Python: `--help` or `-h` among plain words, the argparse error for words past `<plan> <id-or-title>`, the refusal for a plan that does not exist, and `item <plan> <id> --json` without a change, which reads the row and writes nothing (part of `#617`).
