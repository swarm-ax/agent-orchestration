---
bump: patch
---

- Check `plan:`, GitHub issue URL, short `owner/repo#N`, valid `.threads.json` sidecars, and ref-derived `requireNoPause` calls against Python's `work_hold` pause scope in `commands-dispatch/pause-check.ts` instead of falling back on unrelated pauses.
