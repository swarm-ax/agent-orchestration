---
bump: patch
---

- Retry `EAGAIN` with a bounded 2 ms `Atomics.wait` loop (5 s without data) in `hook probe` (`engine/src/main.ts`) so chunked or delayed stdin pipes on Node 26 no longer exit 1 when `node:process` leaves fd 0 non-blocking. Also replace synchronous `readSync(0, ...)` start barriers in `mutation-mixed.process.test.ts` and `burst-128.process.test.ts` with `process.stdin` stream waits (Part of `#618`).
