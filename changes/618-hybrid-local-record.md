---
bump: patch
---

- Under `hybrid` the engine keeps a local record of each routed call (`#618`): command, flag names, stage, exit code or defer reason, and milliseconds, never argument values. It is one file per UTC day in `agent-orchestration/engine-calls/` under the XDG state folder (folder 0700, files 0600), about 1 MiB a day at most, kept 30 days. `AO_ENGINE_RECORD=0` turns it off.
