---
bump: patch
---

- Native `dispatch-check` evaluates avoided-model, emergency, metered-pool, and provider/effort mismatches in `verdict-settings.ts` without intermediate deferrals, allows approved `pay_per_use: ask` dispatches and `extra-high`/`x-high` effort aliases natively, and keeps unported sub-cases deferring with zero writes (Part of `#618`).
