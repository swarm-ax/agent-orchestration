---
bump: patch
---
- Native `dispatch-check` compares a T3 observation's provider stripped, as Python does; a provider with surrounding whitespace is no longer answered as `unverified` (Part of #618).
