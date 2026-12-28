"""Object-only Git evidence, scoped to one repository and one observation."""

import re
import shlex
import subprocess
from functools import lru_cache
from time import monotonic


_OID = rb"[0-9a-f]{40}"
_STAGE = re.compile(rb"(100644|100755) (" + _OID + rb") ([123])\t(.+)", re.DOTALL)
_MODIFY = re.compile(rb":(100644|100755) \1 " + _OID + rb" (" + _OID + rb") M")


def _union_hunks(run, ids):
    blobs = [run("cat-file", "blob", oid) for oid in ids]
    if any(rc or b"\0" in data for rc, data in blobs):
        return False
    target = blobs[-1][1]
    width = max(7, 2 + max((len(m[0]) for _, blob in blobs[:3]
                            for m in re.finditer(rb"(?m)^[<|=>]+", blob)), default=0))
    if width > 128:
        return False
    rc, out = run("merge-file", "--diff3", f"--marker-size={width}", "-L", "ours", "-L", "base",
                  "-L", "theirs", "--object-id", "--stdout", ids[1], ids[0], ids[2])
    marks = tuple(c * width + label for c, label in
                  zip((b"<", b"|", b"=", b">"), (b" ours", b" base", b"", b" theirs")))
    parts = re.split(b"(?m)^(" + b"|".join(map(re.escape, marks)) + rb")\r?\n", out)
    if not 0 < rc < 127 or len(parts) != 8 * rc + 1:
        return False
    pos = 0
    for i in range(0, 8 * rc, 8):
        context, start, ours, base, removed, mid, theirs, end = parts[i:i + 8]
        if ((start, base, mid, end) != marks or removed or not ours.endswith(b"\n")
                or not theirs.endswith(b"\n") or not target.startswith(context, pos)):
            return False
        pos += len(context)
        length = len(ours) + len(theirs)
        if target[pos:pos + length] not in (ours + theirs, theirs + ours):
            return False
        pos += length
    # merge-file can synthesize a newline inside a conflict at EOF.
    return (target[pos:] == parts[-1]
            and (bool(parts[-1]) or all(blob.endswith(b"\n") for _, blob in blobs[1:3])))


def _union_tree(run, old, new, tree, fields):
    conflicts = {}
    for entry in fields[:fields.index(b"")]:
        if not (stage := _STAGE.fullmatch(entry)):
            return False
        mode, oid, number, path = stage.groups()
        entries = conflicts.setdefault(path, [])
        if number != str(len(entries) + 1).encode() or (entries and mode != entries[0][0]):
            return False
        entries.append((mode, oid))
    rc, raw = run("diff-tree", "-r", "--no-renames", "--raw", "--no-abbrev", "--ignore-submodules=none",
                  "-z", tree, new.tree, "--")
    diff = raw.split(b"\0")
    if rc or not conflicts or len(diff) != 2 * len(conflicts) + 1 or diff.pop() != b"":
        return False
    for entry, path in zip(diff[::2], diff[1::2]):
        stages = conflicts.pop(path, ())
        if len(stages) != 3 or not (change := _MODIFY.fullmatch(entry)) or change[1] != stages[0][0]:
            return False
        ids = [oid for _, oid in stages]
        sources = [commit.encode() + b":" + path + b"\0" for commit in (old.base, new.base, old.head)]
        if run("cat-file", "--batch-check=%(objectname)", "-Z", data=b"".join(sources)) != (
                0, b"\0".join(ids) + b"\0"):
            return False
        attr = path + b"\0merge\0"
        for source in ((), ("--source=" + new.base,), ("--source=" + old.head,), ("--source=" + new.head,)):
            rc, value = run("check-attr", *source, "-z", "--stdin", "merge", data=path + b"\0")
            if rc or value not in (attr + b"unspecified\0", attr + b"set\0"):
                return False
        if not _union_hunks(run, [*ids, change[2]]):
            return False
    return not conflicts


class VersionObservation:
    def __init__(self, core, root, subject, target=None):
        self.core, self.root, self.subject = core, root, subject
        self.v = core._sibling_module("orch_gate_version")
        self.target = target
        self.objects = {}
        self.git = lru_cache(None)(self._git)
        self.merge_base = lru_cache(None)(
            lambda a, b: core._landing_preflight._landing_merge_base(core, root, a, b))

    def _git(self, *args):
        try:
            return self.core._git(self.root, "--no-replace-objects", *args)
        except UnicodeError:
            return 128, ""

    def unknown(self, missing, *ends):
        remote = self.target.remote if self.target else None
        shallow = self.git("rev-parse", "--is-shallow-repository") == (0, "true\n")
        fetch = ["git", "-C", self.root, "fetch"]
        if shallow:
            fetch.append("--unshallow")
        if remote:
            fetch.append(remote)
            if not shallow and self.target.branch:
                fetch.append("refs/heads/" + self.target.branch)
                item = self.core.ForgeItem.parse(self.subject)
                if item and item.repo.startswith("github.com/"):
                    fetch.append(f"refs/pull/{item.item_id}/head")
        elif not shallow:
            fetch.append("--all")
        return self.v.Unavailable(missing, ends, f"run {shlex.join(fetch)} or point --repo-dir at a checkout containing these objects")

    def load_objects(self, row, prior):
        """One batch checks the exact commits and resolves both trees without replacement refs."""
        objects = {}
        for receipt in (row, prior):
            for field in ("base", "head"):
                oid = receipt.get(field)
                if isinstance(oid, str) and self.core.COMMIT_SHA.fullmatch(oid):
                    objects[oid] = "commit"
                    if field == "head":
                        objects[oid + "^{tree}"] = "tree"
        if self.target and isinstance(self.target.tip, str) and self.core.COMMIT_SHA.fullmatch(self.target.tip):
            objects[self.target.tip] = "commit"
        objects = {key: kind for key, kind in objects.items() if key not in self.objects}
        if not objects:
            return
        try:
            result = subprocess.run(
                ["git", "--no-replace-objects", "cat-file", "--batch-check=%(objectname) %(objecttype)"],
                cwd=self.root, text=True, capture_output=True, check=True,
                input="".join(key + "\n" for key in objects),
            )
            lines = result.stdout.removesuffix("\n").split("\n")
            if len(lines) != len(objects):
                return
            for (key, kind), line in zip(objects.items(), lines):
                oid, _, actual = line.partition(" ")
                if actual == kind and self.core.COMMIT_SHA.fullmatch(oid) and (kind == "tree" or key == oid):
                    self.objects[key] = oid
        except (OSError, UnicodeError, subprocess.CalledProcessError):
            return

    def read(self, row, source, *, supplied=None, target=None, resolved=None):
        start, head = row["base"], row["head"]
        if not all(isinstance(oid, str) and self.core.COMMIT_SHA.fullmatch(oid) for oid in (start, head)):
            return self.unknown("full commit IDs", str(start), str(head))
        if start not in self.objects or head not in self.objects:
            return self.unknown("reviewed commits", start, head)
        base = resolved or self.merge_base(start, head)
        if not base:
            return self.unknown("unique merge-base", start, head)
        tree = self.objects.get(head + "^{tree}")
        if not tree:
            return self.unknown("root tree", start, head)
        return self.v.VersionFacts(self.subject, source, supplied or start, base, head, tree, target,
                                   row.get("patch_id"), row.get("version_diff", "absent"))

    def _raw_git(self, *args, data=None):
        deadline = self.core._git_deadline.get()
        try:
            proc = subprocess.run(["git", "--no-replace-objects", *args], cwd=self.root, capture_output=True,
                                  input=data, timeout=None if deadline is None else max(0, deadline - monotonic()))
        except (OSError, subprocess.TimeoutExpired):
            return 128, b""
        return proc.returncode, proc.stdout

    def replay(self, old, new, *, allow_rewrite=False, allow_union_conflict=False):
        ends = old.base, old.head, new.base, new.head
        rc, _ = self.git("merge-base", "--is-ancestor", old.base, new.base)
        if rc == 1 and not allow_rewrite:
            return self.v.VersionReplay(False)
        if rc not in (0, 1):
            return self.unknown("base ancestry", *ends)
        forward = rc == 0
        if not forward:
            rc, _ = self.git("merge-base", "--is-ancestor", new.base, old.base)
            if rc == 0:
                return self.v.VersionReplay(False)
            if rc != 1:
                return self.unknown("base ancestry", *ends)
            rc, _ = self.git("merge-base", old.base, new.base)
            if rc == 1:
                return self.v.VersionReplay(False)
            if rc:
                return self.unknown("base ancestry", *ends)
        args = ("merge-tree", "--write-tree")
        explicit = (*args, "--merge-base=" + old.base, new.base, old.head)
        if allow_union_conflict and forward and not (old.target and new.target and old.target.ref != new.target.ref):
            rc, raw = self._raw_git(*args, "-z", *explicit[2:])
            tree, *fields = raw.split(b"\0")
            if rc == 1 and re.fullmatch(_OID, tree) and b"\0\0" in raw and _union_tree(self._raw_git, old, new, tree, fields):
                return self.v.VersionReplay(forward, new.tree, union_conflict=True)
            out = tree.decode("ascii", "replace") if rc == 1 or fields == [b""] else ""
        else:
            rc, out = self.git(*explicit)
        if rc == 129:
            if not forward or self.merge_base(new.base, old.head) != old.base:
                return self.v.Unavailable("explicit merge-base replay", ends,
                                          "upgrade Git to support git merge-tree --write-tree --merge-base")
            rc, out = self.git(*args, new.base, old.head)
        if rc == 129:
            return self.v.Unavailable("ort replay", ends, "upgrade Git to support git merge-tree --write-tree")
        tree = out.partition("\n")[0]
        if (rc not in (0, 1) or not self.core.COMMIT_SHA.fullmatch(tree)
                or (rc == 0 and out.strip() != tree)
                or (tree != new.tree and self.git("cat-file", "-t", tree) != (0, "tree\n"))):
            return self.unknown("ort replay tree", *ends)
        return self.v.VersionReplay(forward, conflict=True) if rc else self.v.VersionReplay(forward, tree)

    def adapter_range(self, witness, source, row=None):
        """Use only a validated adapter observation already bound to the admitted subject."""
        target = self.target
        head, tip = target.head, target.tip
        if (not target.reviewable or not target.branch or not head or not tip
                or tip not in self.objects or head not in self.objects):
            return self.unknown("adapter commits", tip or "target", head or "head")
        base = self.merge_base(tip, head)
        if not base:
            return self.unknown("unique merge-base", tip, head)
        if (witness.head and witness.head.lower() != head) or (
                witness.base and (not self.core.COMMIT_SHA.fullmatch(witness.base.lower())
                                  or self.merge_base(witness.base.lower(), head) != base)):
            return self.v.Unavailable("matching reviewed range", (base, head),
                                      f"review the adapter range and pass --base {base} --head {head}")
        return self.read({**(row or {}), "base": tip, "head": head}, source, supplied=witness.base,
                         target=self.v.VersionTarget(target.branch, tip, target.remote), resolved=base)

    def current(self, row, witness, snapshot_tip):
        target = self.target
        observed = None
        if target and target.tip and target.branch and target.head == row["head"] and target.reviewable:
            observed = self.v.VersionTarget(target.branch, target.tip, target.remote)
        if observed and observed.tip == snapshot_tip:
            return self.adapter_range(witness, self.v.VersionSource("snapshot", row["run_id"]), row)
        return self.read(row, self.v.VersionSource("manual", row["run_id"]),
                         supplied=witness.base, target=observed, resolved=row["base"])

    def compare(self, prior, new, *, allow_rewrite=False, allow_union_conflict=False):
        v = self.v
        target = prior.get("version_target")
        if target is not None and not (isinstance(target, (list, tuple)) and len(target) == 3
                                       and all(isinstance(x, str) for x in target[:2])
                                       and (target[2] is None or isinstance(target[2], str))):
            return v.VersionComparison("unknown", error=v.Unavailable(
                "historical target", (prior["head"],), "restore version_target from the original review receipt"))
        old = self.read(prior, v.VersionSource("historical", prior["run_id"]),
                        target=v.VersionTarget(*target) if target else None)
        replay = None
        if (isinstance(old, v.VersionFacts) and old.base != new.base
                and (allow_rewrite or not (old.target and new.target and old.target.ref != new.target.ref))):
            replay = self.replay(old, new, allow_rewrite=allow_rewrite, allow_union_conflict=allow_union_conflict)
        return v.classify_version(old, new, replay, allow_rewrite=allow_rewrite, allow_union_conflict=allow_union_conflict)

    def preserves(self, source, target):
        result = self.transition(dict(base=source[0], head=source[1]), *target)
        return result.kind in ("identical", "base-update-preserving-patch")

    def transition(self, prior, base, head, *, allow_union_conflict=False):
        current = {"base": base, "head": head}
        self.load_objects(current, prior)
        new = self.read(current, self.v.VersionSource("manual", head))
        if isinstance(new, self.v.Unavailable):
            return self.v.VersionComparison("unknown", error=new)
        return self.compare({"run_id": prior["head"], **prior}, new, allow_union_conflict=allow_union_conflict)
