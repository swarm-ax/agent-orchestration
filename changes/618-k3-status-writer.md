---
bump: patch
---

- Add native `status` command writer (`engine/src/commands/assets/status.ts`, exported from `engine/src/commands/assets/entry.ts`) over K2a `editAssetsTransaction` and K2b `editProviderLines` / `admitAssetsMapping`, with argparse parity, pre-lock admission deferrals, `daemon.durability` forwarding, lock K contention action line, and Suite 2 differential tests against Python (`#618`, K3). Native writers stay off until K7.
