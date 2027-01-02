---
bump: patch
---

- Enable native `review-round` under `hybrid` mode (`STAGE_1` + `PROVEN`) while keeping every `--land` argparse prefix form (`--la`, `--lan`, `--land`, `--la=*`, `--lan=*`, `--land=*`) deferred to Python via `noLand`, leaving `land-check` outside hybrid activation.
