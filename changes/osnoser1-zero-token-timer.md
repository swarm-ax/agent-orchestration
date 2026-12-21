---
bump: minor
---

- Zero-token supervision, slice 2c (`#612`): `node engine/src/supervision/entry.ts timer install|uninstall [--scheduler systemd|launchd|cron] [--apply]` installs a per-user timer that runs the local tick every `preferences.tick.timer_minutes` minutes (default 5, an integer from 2 to 60). It writes a systemd user service and timer on Linux when the user manager answers, a launchd agent on macOS, or one marked crontab line otherwise. Without `--apply` it prints the exact diff and the activation commands and writes nothing; re-installing is a no-op; a unit without the `ao-supervision-timer` marker is a conflict and is never overwritten. `AO_SUPERVISION=0` blocks `install --apply` and turns every tick into a no-op; uninstall always runs. The unit sets `NODE_COMPILE_CACHE`, which cuts each tick's Node start-up CPU.
