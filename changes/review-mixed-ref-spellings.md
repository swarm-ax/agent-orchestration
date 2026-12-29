---
bump: patch
---

- Admit non-GitHub forge shorthand ref spelling mixes (such as `host/owner/repo#N` with cleaned `host-owner-repo#N`, hostless, and `.git` spellings) and distinct-authority non-GitHub rows in native `review-round` scope admission, matching Python's `orch_gate_identity_kind.py` shorthand rules while preserving fail-closed defers on legacy, truncated, contradictory, and hyphen-ambiguous spellings.
