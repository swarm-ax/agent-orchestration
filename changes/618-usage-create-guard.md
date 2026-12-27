---
bump: patch
---
- The TypeScript usage writer now blocks automatic Python fallback before attempting to create a missing ledger, even if the first append fails.
- For a ledger owned by another user in a sticky directory writable by the group or others, TypeScript now leaves the append to Python so the kernel applies its file creation rules.
