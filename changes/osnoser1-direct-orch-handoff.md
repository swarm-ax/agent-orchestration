---
bump: patch
---

- A direct `python3 …/scripts/orch.py <command>` call now hands the same arguments to the sibling `scripts/orch` launcher whenever the launcher would not pick Python (`AO_ENGINE` set to anything but `python`, and `AO_NATIVE` not `0`), so `hybrid` and `ts` see it as they see `scripts/orch <command>`. With `AO_ENGINE` unset, empty or `python`, or `AO_NATIVE=0`, nothing changes. `orch.py hook` stays in Python, and a missing or unusable launcher, no `/bin/sh` or no `python3` on `PATH` keeps the call in Python (Part of #618).
