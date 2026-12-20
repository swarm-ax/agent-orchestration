---
bump: patch
---

- Replace the unbounded local `unittest discover` instruction in `AGENTS.md` with bounded `python3 tools/repo.py unit-shards --base origin/main --run`, and add a two-line ephemeral PR-Owner contract to `references/brief-template.md`.
