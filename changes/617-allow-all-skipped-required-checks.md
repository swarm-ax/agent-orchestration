---
bump: patch
---
- Hold TypeScript landing when every required check on the PR head is skipped or neutral. Repositories that intentionally skip all required checks can set `preferences.landing.allow_all_skipped_required_checks: true` (Part of #617).
