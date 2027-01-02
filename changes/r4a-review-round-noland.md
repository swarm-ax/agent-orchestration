---
bump: patch
---

- Release `review-round` to the native engine (`RELEASED` in `orch-launcher.sh`, `STAGE_1` + `PROVEN` in `stages.ts`) while keeping every `--land` argparse prefix form (`--la`, `--lan`, `--land`, `--la=*`, `--lan=*`, `--land=*`) deferred to Python via `noLand`, leaving `land-check` outside hybrid activation.
