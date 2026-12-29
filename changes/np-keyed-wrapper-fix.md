---
bump: patch
---

- Check that the Node bundle shares Python's keyed-call lock and receipt store (`must-native.ts --keyed-shared`) instead of requiring it to defer keyed calls as the native binary does; this unblocks the `engine-build` smoke step since the bundle is built from `src/cli.ts`.
