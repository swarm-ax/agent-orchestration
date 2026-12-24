---
bump: patch
---

- The engine's `check` now answers on a host whose assets use quoted block and flow keys, non-ASCII values, and hyphenated strings with digit runs, including inline timestamp maps. It now defers on a flow value with a stray bracket, an open quote or blank entries, and on a follow-up time that Python does not read.
