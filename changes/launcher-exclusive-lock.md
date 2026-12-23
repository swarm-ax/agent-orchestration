---
bump: patch
---

- Parallel `orch install` runs no longer both take the install lock on hosts whose `mkdir` is not atomic, such as Ubuntu 26.04 with uutils coreutils. The lock is now a file created with the shell's exclusive create, released only by the installer that holds it, and taken over once it is ten minutes old (a lock folder left by an older launcher included).
