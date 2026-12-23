---
bump: patch
---

- The engine judges a PR's findings together with its linked issues' (`engine/src/commands/review/linked-findings.ts`, `#1716`, part of `#617`). `linkedFindings` reads the PR's and the issues' reviews in ledger order under the PR's rule on the landing range. A blocking finding clears only through an eligible `--resolves` of its run, recorded under the PR or the issue; a later clean round alone clears nothing. An issue's finding leaves the verdict only when the caller proves it is another PR's.
- `holdAction` names each finding's ref, run and range and prints the PR's command that resolves them, or defers when a value is not a plain ledger key or commit. `openFindings` takes an optional landing range; without one nothing changes. Nothing runs this yet: the routing slice (B7) wires it.
