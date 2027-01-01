---
bump: patch
---

- Wire the native CLI (`wire-native.ts`) to the common SQLite keyed receipt store so keyed mutations run and replay without Python, and replace the `must-native-keyed.ts` Python-fallback exception with positive native proofs (Part of #618).
