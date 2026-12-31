---
bump: patch
---

- Size the shared local verification and native-build slot pools from the CPUs of the host or container, not from the caller's CPU affinity: a command pinned with `taskset` now competes for every slot instead of only the first. Cpusets and CPU quotas still shrink the pool.
