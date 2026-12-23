---
bump: patch
---

- `supervise digest` ranks `unparsed` plans after every other kind (`#1631`), so Markdown drafts in a plans dir can no longer fill `top_k` or the token budget ahead of `failed`, `stalled`, `not open`, `owner-missing` or `repo-unavailable` alerts. The guide says to keep review reports and briefs outside the plans dirs.
