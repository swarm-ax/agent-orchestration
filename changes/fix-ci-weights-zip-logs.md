---
bump: patch
---

- Fetch CI run logs from the zip archive endpoint in `tools/ci_weights.py` so `--record-weights-from-ci` works past 30 jobs, and refresh `tools/suite-weights.json` from `validate` run `50539871804`.
