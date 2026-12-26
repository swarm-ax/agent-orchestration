---
bump: patch
---

- Run `status <provider> ok|low` in the TypeScript engine and native binary when the runtime is set to `ts` (#618).
- Set `AO_ASSETS_LOCK_WAIT_SECONDS` to a positive duration with millisecond precision to override the 15-second `status` lock wait.
