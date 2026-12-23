---
bump: patch
---

- Under `hybrid` the engine keeps a local record of each routed call (`#618`): command, flag names, stage, exit code or defer reason, and milliseconds, never argument values. It is `agent-orchestration/engine-calls.jsonl` under the XDG state folder, mode 0600, at most two files of 1 MiB. `AO_ENGINE_RECORD=0` turns it off.
