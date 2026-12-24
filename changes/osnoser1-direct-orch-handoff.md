---
bump: patch
---

- A direct `python3 …/scripts/orch.py <command>` call now hands the same arguments to the sibling `scripts/orch` launcher whenever the launcher would not pick Python (`AO_ENGINE` set to anything but `python`, and `AO_NATIVE` not `0`), so `hybrid` and `ts` see it as they see `scripts/orch <command>`. With `AO_ENGINE` unset, empty or `python`, or `AO_NATIVE=0`, nothing changes. `orch.py hook` stays in Python. So does the script that `AO_PYTHON_CLI` names, and so does a call whose arguments or environment hold U+FFFD or bytes that are not UTF-8, which the engine refuses. A missing or unusable launcher, no `/bin/sh`, or no `python3` on `PATH` also keeps the call in Python (Part of #618).
