---
bump: patch
---

- The engine now leaves to Python argument shapes it answered differently from `orch.py`: a `classify` flag given twice, a blank `--assets` or `--repo` path on `classify`, `policy` and `surface`, and a separate `-` value that argparse may reject; and `classify` with `harnesses` overlays in assets.yaml. `classify`, `policy` and `surface` also leave an assets.yaml with a duplicate provider id to Python, which refuses it (#618).
