---
bump: patch
---

- Admit GitHub `kind=pr` (`proof.fetch`) ref mixes paired with unproven hyphenated slugs or bare `#N` rows (and GitHub `kind=unknown` + `proof.fetch` shorthand rows against URL/canonical requests) in native `review-round` scope admission, matching Python's `orch_gate_identity_kind.py` and `orch_identity_admission.py` `rc=0`/`rc=1`/`rc=3` (`inspect identity`) behavior while preserving fail-closed zero-write defers on legacy or exact-subject review rows, truncated slugs, and contradictory identities.
