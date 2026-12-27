---
bump: patch
---
- Fail native builds whose code iterates a Map with its entries iterator, which optimized scriptc builds can miscompile into wrong numbers or crashes, and iterate those Maps by value, key, `forEach` or a copied array instead.
