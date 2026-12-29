---
bump: patch
---

- Resolve the installed skill directory from `AO_SKILL_DIR` first (validated: absolute existing directory containing `SKILL.md`), falling back to `AO_PYTHON_CLI` and then the module URL, and export `AO_SKILL_DIR` from `orch-launcher.sh`.
- Preserve Python's `"unknown"` version receipt for readable/unversioned `SKILL.md` in `scope`, allow `AO_SKILL_DIR` in board/tick/backlog steering filters, prefer explicit `AO_SKILL_DIR` in board skill-version reads, and propagate request `env` so `scope`, `slice-c`, and `--rpc-worker` honor or report invalid `AO_SKILL_DIR`.
