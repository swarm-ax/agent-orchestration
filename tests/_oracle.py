"""Recorded answers of the scripts a local module replaced, so the matching tests keep running after scripts/ is gone.

While the scripts exist, every answer must equal the script's and the recorded digest. Without them the recorded digest is
the oracle. `ORACLE_UPDATE=1` records the digests (only from answers where the script and the module agree).
"""

import hashlib
import json
import os
from pathlib import Path

DIRECTORY = Path(__file__).parent / "fixtures" / "oracle"
WIDTH = 16
ABSENT = object()


def canon(value):
    """A repr that does not depend on set order, the hash seed or a temporary path."""
    if isinstance(value, (set, frozenset)):
        return f"{type(value).__name__}({{{', '.join(sorted(canon(item) for item in value))}}})"
    if isinstance(value, dict):
        return "{" + ", ".join(f"{canon(key)}: {canon(item)}" for key, item in value.items()) + "}"
    if isinstance(value, (list, tuple)):
        inner = ", ".join(canon(item) for item in value) + ("," if isinstance(value, tuple) and len(value) == 1 else "")
        return ("[%s]" if isinstance(value, list) else "(%s)") % inner
    return repr(value)


def digest(value):
    return hashlib.sha256(canon(value).encode("utf-8", "surrogatepass")).hexdigest()[:16]


class Oracle:
    def __init__(self, name):
        self.path = DIRECTORY / f"{name}.json"
        self.update = os.environ.get("ORACLE_UPDATE") == "1"
        if self.update and os.geteuid() == 0:
            raise RuntimeError("ORACLE_UPDATE=1 records the permission cases: run it as a non-root user")
        self.recorded = json.loads(self.path.read_text(encoding="utf-8")) if self.path.is_file() else {}
        self.fresh = {}
        self.failed = set()
        self.counts = {}

    def check(self, test, group, label, answer, old=ABSENT, *, frozen=True):
        """Compare `answer` with the script's `old` unless it is ABSENT, and with the recorded digest when `frozen`."""
        if old is not ABSENT:
            try:
                test.assertEqual(canon(answer), canon(old), label)
            except AssertionError:
                self.failed.add(group)
                raise
        if not frozen:
            return
        number = self.counts[group] = self.counts.get(group, 0) + 1
        if self.update and old is not ABSENT:
            self.fresh.setdefault(group, []).append(digest(answer))
            return
        recorded = self.recorded.get(group, "")[(number - 1) * WIDTH:number * WIDTH]
        test.assertEqual(recorded, digest(answer), f"case {number} of {group}: {label!r}; ORACLE_UPDATE=1 records it while scripts/ still exists")

    def save(self):
        if self.update and self.fresh:
            DIRECTORY.mkdir(parents=True, exist_ok=True)
            merged = {**self.recorded, **{group: "".join(items) for group, items in self.fresh.items() if group not in self.failed}}
            self.path.write_text(json.dumps(merged, indent=0, sort_keys=True) + "\n", encoding="utf-8")
