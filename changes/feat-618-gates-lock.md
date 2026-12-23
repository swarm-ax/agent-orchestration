---
bump: patch
---

- The gate index lock is a SQLite lock file the engine shares: `orch_gate_state` takes `<realpath(ledger)>.gates.json.lock.sqlite` (or `gates.<sha256(index, ASCII case folded)>.lock.sqlite` in the nearest ancestor where SQLite can open it) instead of an `flock` on `<index>.lock`, and the engine's gate-state port takes the same file. A lock held for more than 30 s, in Python and in the engine, makes the gate record the existing "gate telemetry could not be recorded" note instead of waiting without limit. An earlier release running beside this one still uses the old `.lock` file, so the two do not exclude each other during an update.
