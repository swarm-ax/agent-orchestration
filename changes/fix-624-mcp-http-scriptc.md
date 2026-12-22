---
bump: patch
---

- Clear the three `scriptc 0.5.2` blockers in `engine/src/mcp/` so `src/mcp/http.ts` compiles 100% statically (`1886/1886` statements, `0` errors) with no behavior changes: widen `serveStdio`'s `input` parameter to `Readable | typeof process.stdin` and `output` to `NodeJS.WritableStream` (`SC1090`), iterate `Object.values(localOps)` directly when `tool === "orch_query"` (`SC2003`), and pass `Array.from(pending)` to `Promise.allSettled` (`SC2020`) (part of `#624`, `#618`).
