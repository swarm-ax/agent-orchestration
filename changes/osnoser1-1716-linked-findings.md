---
bump: patch
---

- The engine judges a PR's findings together with its linked issues' (`engine/src/commands/review/linked-findings.ts`, `#1716`, part of `#617`). `linkedFindings` reads the PR's and the issues' reviews in ledger order on the landing range, each round counted only among its own ref's rounds. The PR's rule judges the PR's rows; an issue holds exactly the rows Python's linked-issue check calls blocking. A blocking finding clears only through an eligible `--resolves` of its run, recorded under the PR or the issue; a later clean round alone clears nothing. That resolution is the one difference from Python. An issue's finding leaves the verdict only when the caller proves it is another PR's, and a run recorded under two refs defers.
- `linkedResolutions` checks a PR round's `--resolves` over the linked rounds and requires a port for Python's range checks. `holdAction` names each finding's ref, run and range and prints the PR's command that resolves them, or defers when a value is not a plain ledger key or commit. `openFindings` takes optional linked rounds; without them nothing changes. Nothing runs this yet: the routing slice (B7) wires it.
