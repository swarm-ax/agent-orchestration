---
bump: minor
---

- Add `plan lookup --file <path> --ref <ref>` and `plan ready --file <path> [--overlap off|advisory|hold]` in the TypeScript engine with iterative Kahn critical-path ordering and deterministic overlap detection (`#492`, part of `#606`, `#1296`).
- Add `item <plan> --by-ref <ref> [--json]` lookup and atomic single-match `item <plan> --by-ref <ref> --state <state>` updates under the existing `path + ".items.lock"` file lock, plus malformed `orch:items` marker validation and `preferences.plans.overlap` (`off` | `advisory` | `hold`) enforced at `item ready` and `item --dispatch`.
