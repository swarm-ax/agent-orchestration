---
bump: patch
---

- Answer `tick --help` and `tick -h` natively via `commands/shared/help.ts` before loading host state when output is uncoloured UTF-8, deferring coloured, TTY, non-UTF-8, or multi-argument help invocations to Python (Part of #618, Part of #2043).
