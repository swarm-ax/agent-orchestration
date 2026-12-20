---
bump: minor
---

- Add a prompt-cached reachability bar (`real|ci` vs `contrived`) to reviewer brief Zone A and an optional backwards-compatible `adjudicated?: string[]` input that emits `ADJUDICATED (DO NOT RE-LITIGATE):` in delta brief Zone C in `engine/src/brief.ts`, with unit tests in `engine/src/brief.test.ts` (`Part of #1171`).
- Document the reachability bar, optional additive `ITEMS:` finding header, and `ADJUDICATED (DO NOT RE-LITIGATE):` delta convention in `skills/agent-orchestration/references/review.md`, noting that automated `ITEMS:` parsing and `--adjudicate` gate enforcement ship in Slice 1 of #1171 (`Part of #1171`).
