---
bump: patch
---

- The TypeScript engine now answers more `item` calls without Python: `--help` or `-h` among plain words, the argparse error for words past `<plan> <id-or-title>`, the refusal for a plan that does not exist, and `item <plan> <id> --json` without a change, which reads the row, its threads' harness tags included, and writes nothing (part of `#617`).
- The engine's `--help` answers and the `item` argparse error now leave the call to Python when `PYTHONIOENCODING` asks for another encoding than UTF-8, in which Python writes even ASCII text as other bytes.
