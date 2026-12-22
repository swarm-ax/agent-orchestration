---
bump: patch
---

- The supervision tick built natively by scriptc no longer stops with exit 1 ("null is not representable in a 'string' slot") on an in-progress item whose Threads cell is empty (`#615`): the per-item thread list is typed as `(string | null)[]`, so the native build answers `no-thread` as Node does. A process test builds the supervision entry with scriptc and compares its `tick` with Node's; it is skipped when clang is not on PATH.
