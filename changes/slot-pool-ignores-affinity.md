---
bump: patch
---

- Local native builds are no longer limited by CPU count or load: only free host memory and the unreclaimable memory of the cgroup hold one back. `AO_NATIVE_BUILD_SLOTS` still caps the pool; `AO_NATIVE_BUILD_MAX_LOAD` no longer has an effect.
- Size the heavy verification pool at two slots per five CPUs instead of one, up to eight, counted from the host or container and not from the caller's CPU affinity, so a command pinned with `taskset` competes for every slot.
