---
bump: patch
---

- Handle native `log --event complete --full` when `--ref` is a forge URL or short ref with a resolved `pr` or `issue` identity from a fetch remote in the checkout (deferring `unknown` and `unverified` identities to Python).
