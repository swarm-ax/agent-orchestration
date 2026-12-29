---
bump: patch
---

- Native `probe` no longer hands off to Python for approval grants its refresh leaves unchanged (no `until`, or a deadline ahead), for dated follow-ups under a harness, or for a pool's own `probe.config_dir`; live `probe` also writes `seen_at` on undated follow-ups. Part of #618.
