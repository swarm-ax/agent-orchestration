---
bump: patch
---

- The daemon acceptance burst (`engine/tooling/daemon-perf-bench.ts`) waits up to 60 s per writer instead of the 5 s client deadline, and names the cause (socket error, no reply, or invalid reply) when a writer gets no reply. A loaded CI shard crossed 5 s with 128 concurrent durable writers and reported `128 writers failed: undefined`. Production client behaviour is unchanged.
