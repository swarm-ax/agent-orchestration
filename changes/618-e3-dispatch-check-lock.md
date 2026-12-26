---
bump: patch
---
- Move heavy ledger and git reads in TypeScript `dispatch-check` outside `reviews.lock.sqlite` onto the shared fail-closed read journal (`createReadJournal`, `scanLedger`, `watchPlainGit`, and `selectAncestors`) with up to 3 optimistic retries outside the lock plus 1 serialized fallback (Part of #618 / #617).
- Persist governance archive summaries only outside locks after committing to a handled verdict, never on defer, and defer pre-lock when cross-repo shadow checks inspect git object presence (`cat-file -e`).
