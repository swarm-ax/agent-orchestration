---
bump: patch
---

- The engine `review-pack` command (`node engine/src/cli.ts review-pack`) passes three sieve options from the command line (`#617` Slice B2a). `--generated-globs GLOB` (repeatable) excludes matching files from the debug and heuristic checks. `--parity-pairs LEFT:RIGHT` (repeatable, each side a `,`/`|` list of suffixes such as `.py:.mts,.ts`) opts into the dual-engine smell. `--concurrency-layers NAME=KW[,KW]` (repeatable, one entry per name) replaces the default layer keywords. A malformed glob, pair or layer exits 2 with `action: see review-pack --help`, and so does a value with a control character or a Unicode line or paragraph separator. The lineage-request flags `--repo`, `--pr`, `--state-db` and `--linked-issue` are validated the same way, and repeating `--repo`, `--pr` or `--state-db` exits 2. The lineage section that uses them is added separately.
