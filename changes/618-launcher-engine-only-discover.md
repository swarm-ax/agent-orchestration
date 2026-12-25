---
bump: patch
---

- Add `ENGINE_ONLY='discover'` in `orch-launcher.sh` so engine-only commands never fall through to `orch.py` or export `_AO_RELEASED`: respect `AO_ENGINE=python` and `engine: python` pins (exit 1 with manual `--available` guidance, or a `cannot read <what>` hint when `assets.yaml` is unreadable), run the Node 26+ bundle when usable under `AO_NATIVE=0` or unsupported platforms (otherwise exit 1 with manual guidance), run verified native binaries directly, preserve `AO_NATIVE=require`, and on a first miss start the detached background install without waiting while using the Node 26+ bundle if usable or exiting 1 with manual guidance (`installing in background` when started or running, `not installed` otherwise; Part of `#618`; land after `discover` lands in the engine).
