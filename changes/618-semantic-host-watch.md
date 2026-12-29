---
bump: patch
---

- `select` and `dispatch-check` verify `plans/`, `.gates.json`, and scoped Git checkout state (`HEAD`, target remote refs, `packed-refs`, and `.git/config` semantic identity settings) instead of invalidating on unrelated plan edits, other-ref gate updates, `touch .git/config`, `branch.*` additions, or unrelated remote refs. Unreadable, malformed, symlink-swapped, or relevant changes still fail closed.
- Add reusable deterministic `G1-lock` contention probe (`engine/tooling/parity/g1-lock-probe.ts`) for `select`, `dispatch-check`, `review-round`, and `land-check`.
