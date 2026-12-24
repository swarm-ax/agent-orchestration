---
bump: patch
---

- `land-check` no longer holds `required verification` forever after a rebase with added fix commits (`#1767`). A clean full review that qualifies as the independent reviewer, has no `UNEXECUTED:` of its own and examined exactly the landing `base..head` now verifies every gap recorded before it. Before, only a review of the gap's own range, or of a range git proved carries it (same base and lineage, or an identical patch), cleared a gap. A delta, a review of any other range, a same-family review and a gap recorded after the review still hold.
