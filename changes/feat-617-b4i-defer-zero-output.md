---
bump: patch
---

- The TypeScript `review-round` now prints nothing and makes no gate call when it hands the command back to Python (part of `#617`). It is not yet wired into `cli.ts`. `held` (`engine/src/commands/review/report-text.ts`) keeps a command's lines and writes in order. When the command defers, `held` drops them, so Python's rerun prints the whole command once. Any other end passes them on in order, as Python printed and made them before it returned or raised. The round holds its lines from the compatibility warnings until right before the ledger append. The report after the append (`finishRecording`) holds its lines and its observe, hold and passed calls until it ends. A non-ASCII `--rebase-from` or `--merge-from` now hands the command back before the reviews lock, so no lock file is left. A remote with a partial clone filter counts as a promisor remote, as git counts it.
