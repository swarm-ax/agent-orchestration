---
bump: patch
---
- Ban nested destructuring in `for...of` and `for...in` heads in the TypeScript engine, which scriptc miscompiles into a binary that crashes, and rewrite the existing loops to destructure in the body.
