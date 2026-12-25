---
bump: patch
---

- Add real git, file-read, and compatibility ports for `scope` in `engine/src/commands/review/scope-cli.ts` and the Slice B dispatcher in `engine/src/slice-router/slice-b.ts`, wired through `entry.ts`, `router.ts`, `wire-node.ts`, `wire-native.ts`, `record.ts` (`REASONS`), read-only `FORMS` in `shadow.ts`, and the four `scope` rows in `host-shape/must-answer.json`. `--task`, `--author`/`--author-role`/`--ref` implementation receipts, and policy compatibility warnings stay silent `Defer`. `stages.ts` and `RELEASED` remain unchanged (`#617`).
