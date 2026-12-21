---
bump: patch
---

- Print the pasted forge URL, not its ledger key (`https:-github...`), in the `orch.py scope` and `review-round` commands that `review-round --rebase-from` suggests. Running the old hint recorded an `unverified` ref identity that the rebase check rejected, so the same hint came back every time (`#1390`).
