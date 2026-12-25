---
bump: patch
---

- Implement B7a P5 real `--cap` step, repeated final review `--resolves` (`#1117` Case e), and real linked-issue ledger reader (`ref_identity` / `repo_aliases`) under `engine/src/commands/review/` (`node-cap-ports.ts`, `node-cap-step.ts`, `node-linked-port.ts`), exported exclusively via `entry-p5.ts` without wiring into `wire-node.ts` (`#617`).
