---
bump: minor
---

- Add `preferences.plans.overlap` (`off | advisory | hold`, default `advisory`): a new `item --dispatch` reservation now checks other in-progress items and unsettled dispatch reservations, in the same plan and in other open plans, for the same issue or PR ref. A bare `#N` is scoped only to its plan's declared `Repo:` (never `board.default_repo`); done, dropped, paused, blocked and unclaimed rows never conflict. `advisory` prints the conflicting plan, item and ref; `hold` refuses the reservation and names the `--dispatch STEP --abandon-dispatch` command that retires a stale one (`#492`, `#1334`). `--abandon-dispatch` now says whether the requested dispatch is unknown or already has a recorded child (part of `#492`, `#1334`).
