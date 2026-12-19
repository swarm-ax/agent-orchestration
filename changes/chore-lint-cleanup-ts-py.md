---
bump: patch
---

- Remove discouraged TypeScript lint rules (`import/first`, `import/no-namespace`, `eslint/max-nested-callbacks`, `eslint/max-classes-per-file`) from `engine/.oxlintrc.json` and `swarmready/no-policy-suppression`, relax `import/max-dependencies` from `error` to `warn`, and record the reviewed `.swarmready/config-ratchet/` fragments.
- Remove Python complexity/statement-count rules (`C901`, `PLR0915`) and their unused `per-file-ignores` entries from `ruff.toml`, keeping `B023` on `tests/test_golden.py` and all bug-catching and file-size rules intact.
