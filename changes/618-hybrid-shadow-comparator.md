---
bump: patch
---

- Under `hybrid` the engine compares itself with Python on forms that write nothing (`#618`): it runs its handler, then Python, prints Python's answer and records `same`, `different` or `unstable`. Both outputs of a difference stay on the host, mode 0600 and bounded. `AO_ENGINE_SHADOW=0` turns it off; `AO_ENGINE_SHADOW=N` compares one call in `N`.
