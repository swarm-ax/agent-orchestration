---
bump: minor
---

- Add `#492` slice 1 scoped by-ref lookup and atomic update: `item <plan> --by-ref <ref> [--json]` / `--state <state>` in Python (under existing `.items.lock`, with strict `Repo:` scoping, `--from` parity, and Unicode-aware trailing ref boundaries) and `plan lookup --file <path> --ref <ref>` in TypeScript (part of `#492`, `#606`, `#1296`, `#1334`). Reference-style and bracketed shortcut links in `PR / issue` cells are ignored; use bare refs like `owner/repo#42` or inline GitHub URLs.
