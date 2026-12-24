---
bump: patch
---

- The engine now answers more `log` calls with the same output, ledger row and exit code as Python: argparse refusals of a bad choice or a non-integer (without a suggested command), `--run-id` on a row that stores none, plain `--ref` labels such as `feat/x`, friction `--category`/`--severity` corrections, and punctuation in a friction `--note`.
