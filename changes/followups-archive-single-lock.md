---
bump: patch
---
- Native `followups --expire` writes the archive under the single assets lock, appends to and deduplicates an existing archive as Python does, and follows `preferences.daemon.durability`.
