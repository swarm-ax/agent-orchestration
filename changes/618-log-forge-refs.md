---
bump: patch
---

- The engine now answers `log --event complete` and `log --event friction` when `--ref` is a forge item (`[host/]owner/repo#N`) or a plain `https://github.com/owner/repo/pull|issues/N` URL, with the same stored label and `ref_identity` as Python. `log --event friction --run-id` is answered too. Other spellings, `select` and `revert` still run in Python.
