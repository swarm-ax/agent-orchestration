"""Deterministic candidate-hash manifests binding dirty-tree clean reviews to matching commits."""

import hashlib
import hmac
import os
import re
import stat
import subprocess
import tempfile

MANIFEST_VERSION = b"orch-review-manifest-v1\0"
DELETED_MODE = b"000000"
DELETED_DIGEST = b"\x00" * 32
ALLOWED_MODES = frozenset((b"100644", b"100755", b"120000"))
_MANIFEST_SHA = re.compile(r"[0-9a-f]{64}")
_COMMIT_SHA = re.compile(r"[0-9a-f]{40}")
_CHUNK_SIZE = 65536
_TRACE_ENV_VARS = (
    "GIT_TRACE",
    "GIT_TRACE_PERFORMANCE",
    "GIT_TRACE_PACK_ACCESS",
    "GIT_TRACE_PACKET",
    "GIT_TRACE_SETUP",
    "GIT_TRACE2",
    "GIT_TRACE2_EVENT",
    "GIT_TRACE2_PERF",
)


class ManifestError(ValueError):
    """Raised when a working tree or commit range cannot be hashed unambiguously."""


def valid_digest(value):
    return isinstance(value, str) and bool(_MANIFEST_SHA.fullmatch(value))


def _git_env():
    env = os.environ.copy()
    for name in _TRACE_ENV_VARS:
        env[name] = "0"
    return env


def _git_bytes(root, *args, reject_stderr=False):
    try:
        proc = subprocess.run(
            ["git", "--no-replace-objects", *args],
            cwd=root,
            env=_git_env(),
            capture_output=True,
            check=True,
        )
    except (OSError, subprocess.CalledProcessError) as exc:
        raise ManifestError(f"git {args[0]} failed") from exc
    if reject_stderr and proc.stderr:
        raise ManifestError(f"git {args[0]} reported incomplete traversal")
    return proc.stdout


def _tracked_index_paths(root):
    raw = _git_bytes(root, "ls-files", "-v", "-z", reject_stderr=True)
    tracked = set()
    for entry in raw.removesuffix(b"\0").split(b"\0") if raw else ():
        if len(entry) < 3 or entry[1:2] != b" ":
            raise ManifestError("malformed git ls-files output")
        tag = entry[:1]
        if tag in (b"S", b"s") or (b"a" <= tag <= b"z"):
            raise ManifestError("index entries with assume-unchanged or skip-worktree cannot be bound")
        tracked.add(entry[2:])
    return tracked


def _ignored_paths(root, rel_paths):
    if not rel_paths:
        return set()
    prefixed = []
    expected = set()
    for path in rel_paths:
        if not path or path.startswith((b"/", b"./")) or b"\0" in path:
            raise ManifestError("ambiguous path passed to git check-ignore")
        prefixed.append(b"./" + path)
        expected.add(path)
    try:
        proc = subprocess.run(
            ["git", "--no-replace-objects", "check-ignore", "--no-index", "--stdin", "-z"],
            cwd=root,
            env=_git_env(),
            input=b"\0".join(prefixed) + b"\0",
            capture_output=True,
        )
    except OSError as exc:
        raise ManifestError("git check-ignore failed") from exc
    if proc.returncode not in (0, 1) or proc.stderr:
        raise ManifestError("git check-ignore reported an error")
    if proc.returncode == 1 or not proc.stdout:
        return set()
    if not proc.stdout.endswith(b"\0"):
        raise ManifestError("incomplete git check-ignore output")
    ignored = set()
    for entry in proc.stdout[:-1].split(b"\0"):
        if not entry.startswith(b"./"):
            raise ManifestError("unexpected git check-ignore output")
        unprefixed = entry[2:]
        if unprefixed not in expected:
            raise ManifestError("unexpected git check-ignore output")
        ignored.add(unprefixed)
    return ignored


def _scan_untracked_hazards(root, root_bytes, tracked_paths):
    tracked_dirs = set()
    for path in tracked_paths:
        parent = os.path.dirname(path)
        while parent and parent not in tracked_dirs:
            tracked_dirs.add(parent)
            parent = os.path.dirname(parent)
    stack = [b""]
    while stack:
        rel_dir = stack.pop()
        dir_fs = os.path.join(root_bytes, rel_dir) if rel_dir else root_bytes
        try:
            with os.scandir(dir_fs) as entries:
                items = list(entries)
        except OSError as exc:
            raise ManifestError("unreadable working-tree directory") from exc
        specials = []
        untracked_subdirs = []
        for entry in items:
            name = entry.name
            if name == b".git":
                if rel_dir:
                    raise ManifestError("nested repositories are not supported for manifest binding")
                continue
            rel = name if not rel_dir else rel_dir + b"/" + name
            try:
                st = entry.stat(follow_symlinks=False)
            except OSError as exc:
                raise ManifestError("unreadable working-tree path") from exc
            if stat.S_ISDIR(st.st_mode):
                if rel in tracked_dirs:
                    stack.append(rel)
                else:
                    untracked_subdirs.append(rel)
            elif not stat.S_ISREG(st.st_mode) and not stat.S_ISLNK(st.st_mode):
                specials.append(rel)
        if specials and len(_ignored_paths(root, specials)) < len(specials):
            raise ManifestError("unsupported special file in working tree")
        if untracked_subdirs:
            ignored = _ignored_paths(root, untracked_subdirs)
            for subdir in untracked_subdirs:
                if subdir not in ignored:
                    stack.append(subdir)


def _verify_commit(root, rev):
    if not isinstance(rev, str):
        raise ManifestError("invalid commit SHA")
    normalized = rev.lower()
    if not _COMMIT_SHA.fullmatch(normalized):
        raise ManifestError("invalid commit SHA")
    resolved = _git_bytes(root, "rev-parse", "--verify", "--end-of-options", normalized + "^{commit}").strip()
    if resolved != normalized.encode("ascii"):
        raise ManifestError("commit unavailable")
    return normalized


def _parse_raw_diff(raw):
    if not raw:
        return []
    fields = raw.removesuffix(b"\0").split(b"\0")
    if len(fields) % 2:
        raise ManifestError("incomplete git diff output")
    rows = []
    for header, path in zip(fields[::2], fields[1::2]):
        parts = header.lstrip(b":").split()
        if len(parts) < 5 or not path:
            raise ManifestError("malformed git diff header")
        old_mode, new_mode, old_oid, new_oid = parts[:4]
        rows.append((path, old_mode, new_mode, old_oid, new_oid))
    return rows


def _read_batch_blob(stream, expected_oid):
    header = stream.readline().split()
    if len(header) != 3 or header[0] != expected_oid or header[1] != b"blob":
        raise ManifestError("unexpected git blob object")
    remaining = int(header[2])
    digest = hashlib.sha256()
    while remaining:
        chunk = stream.read(min(remaining, _CHUNK_SIZE))
        if not chunk:
            raise ManifestError("truncated git blob object")
        digest.update(chunk)
        remaining -= len(chunk)
    if stream.read(1) != b"\n":
        raise ManifestError("missing git blob delimiter")
    return digest.digest()


def _hash_git_blobs(root, oids):
    unique = list(dict.fromkeys(oids))
    if not unique:
        return {}
    digests = {}
    with tempfile.TemporaryFile() as requests:
        for oid in unique:
            requests.write(oid + b"\n")
        requests.seek(0)
        with subprocess.Popen(
            ["git", "--no-replace-objects", "cat-file", "--batch"],
            cwd=root,
            env=_git_env(),
            stdin=requests,
            stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL,
        ) as proc:
            for oid in unique:
                digests[oid] = _read_batch_blob(proc.stdout, oid)
            if proc.stdout.read(1) or proc.wait():
                raise ManifestError("invalid git cat-file batch output")
    return digests


def _hash_regular_file(fs_path):
    digest = hashlib.sha256()
    flags = os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0)
    try:
        fd = os.open(fs_path, flags)
    except OSError as exc:
        raise ManifestError("unreadable working-tree file") from exc
    try:
        info = os.fstat(fd)
        if not stat.S_ISREG(info.st_mode):
            raise ManifestError("working-tree entry changed type during hashing")
        with os.fdopen(fd, "rb", closefd=False) as stream:
            while chunk := stream.read(_CHUNK_SIZE):
                digest.update(chunk)
    except OSError as exc:
        raise ManifestError("unreadable working-tree file") from exc
    finally:
        os.close(fd)
    return digest.digest()


def manifest_digest(base, entries):
    normalized_base = base.lower()
    if not _COMMIT_SHA.fullmatch(normalized_base):
        raise ManifestError("invalid base commit SHA")
    digest = hashlib.sha256(MANIFEST_VERSION + normalized_base.encode("ascii") + b"\0")
    for path, mode, content_digest in sorted(entries, key=lambda item: item[0]):
        if mode != DELETED_MODE and mode not in ALLOWED_MODES:
            raise ManifestError("unsupported manifest entry mode")
        if len(content_digest) != 32:
            raise ManifestError("invalid manifest entry digest")
        digest.update(mode + b"\0" + str(len(path)).encode("ascii") + b":" + path + b"\0" + content_digest)
    return digest.hexdigest()


def committed_entries(root, base, head):
    base_sha = _verify_commit(root, base)
    head_sha = _verify_commit(root, head)
    raw = _git_bytes(
        root, "diff-tree", "--raw", "-r", "-z", "--no-abbrev", "--no-renames",
        "--ignore-submodules=none", base_sha, head_sha, "--",
    )
    rows = _parse_raw_diff(raw)
    blob_oids = []
    for _, old_mode, new_mode, _, new_oid in rows:
        if old_mode == b"160000" or new_mode == b"160000":
            raise ManifestError("submodules and gitlinks are not supported for manifest binding")
        if new_mode != DELETED_MODE and new_mode not in ALLOWED_MODES:
            raise ManifestError("unsupported git mode in committed range")
        if new_mode != DELETED_MODE:
            blob_oids.append(new_oid)
    blobs = _hash_git_blobs(root, blob_oids)
    entries = []
    for path, _, new_mode, _, new_oid in rows:
        if new_mode == DELETED_MODE:
            entries.append((path, DELETED_MODE, DELETED_DIGEST))
        else:
            entries.append((path, new_mode, blobs[new_oid]))
    entries.sort(key=lambda item: item[0])
    return entries


def working_tree_entries(root, base):
    base_sha = _verify_commit(root, base)
    if _git_bytes(root, "ls-files", "--unmerged", "-z", reject_stderr=True):
        raise ManifestError("unmerged index entries cannot be bound")
    tracked_paths = _tracked_index_paths(root)
    raw = _git_bytes(
        root, "-c", "core.filemode=true", "diff-index", "--raw", "-z", "--no-abbrev", "--no-renames",
        "--ignore-submodules=none", base_sha, "--", reject_stderr=True,
    )
    cached = _git_bytes(
        root, "-c", "core.filemode=true", "diff-index", "--cached", "--raw", "-z", "--no-abbrev", "--no-renames",
        "--ignore-submodules=none", base_sha, "--", reject_stderr=True,
    )
    base_info = {}
    candidate_paths = set()
    for path, old_mode, new_mode, old_oid, _ in (*_parse_raw_diff(cached), *_parse_raw_diff(raw)):
        if old_mode == b"160000" or new_mode == b"160000":
            raise ManifestError("submodules and gitlinks are not supported for manifest binding")
        if old_mode != DELETED_MODE and old_mode not in ALLOWED_MODES:
            raise ManifestError("unsupported git mode in base tree")
        if new_mode != DELETED_MODE and new_mode not in ALLOWED_MODES:
            raise ManifestError("unsupported git mode in working tree")
        base_info[path] = (old_mode, old_oid)
        candidate_paths.add(path)
    others = _git_bytes(root, "ls-files", "--others", "--exclude-standard", "-z", reject_stderr=True)
    for path in others.removesuffix(b"\0").split(b"\0") if others else ():
        if not path:
            continue
        if path.endswith(b"/"):
            raise ManifestError("nested repositories are not supported for manifest binding")
        candidate_paths.add(path)

    root_bytes = os.fsencode(os.fspath(root))
    _scan_untracked_hazards(root, root_bytes, tracked_paths)
    present = []
    deletions = []
    compare_oids = []
    for path in sorted(candidate_paths):
        if path.startswith(b"/") or b".." in path.split(b"/"):
            raise ManifestError("unsafe path in working tree")
        fs_path = os.path.join(root_bytes, path)
        old_mode, old_oid = base_info.get(path, (DELETED_MODE, None))
        try:
            st = os.lstat(fs_path)
        except (FileNotFoundError, NotADirectoryError):
            if old_mode != DELETED_MODE:
                deletions.append((path, DELETED_MODE, DELETED_DIGEST))
            continue
        except OSError as exc:
            raise ManifestError("unreadable working-tree path") from exc
        if stat.S_ISREG(st.st_mode):
            wt_mode = b"100755" if (st.st_mode & 0o100) else b"100644"
            wt_digest = _hash_regular_file(fs_path)
        elif stat.S_ISLNK(st.st_mode):
            wt_mode = b"120000"
            try:
                wt_digest = hashlib.sha256(os.readlink(fs_path)).digest()
            except OSError as exc:
                raise ManifestError("unreadable symlink") from exc
        elif stat.S_ISDIR(st.st_mode):
            if os.path.exists(os.path.join(fs_path, b".git")):
                raise ManifestError("nested repositories are not supported for manifest binding")
            if old_mode != DELETED_MODE:
                deletions.append((path, DELETED_MODE, DELETED_DIGEST))
                continue
            raise ManifestError("unexpected directory entry in working tree")
        else:
            raise ManifestError("unsupported special file in working tree")
        if old_mode == wt_mode and old_oid is not None:
            compare_oids.append(old_oid)
        present.append((path, wt_mode, wt_digest, old_mode, old_oid))

    base_digests = _hash_git_blobs(root, compare_oids)
    entries = list(deletions)
    for path, wt_mode, wt_digest, old_mode, old_oid in present:
        if old_mode == wt_mode and old_oid is not None and base_digests.get(old_oid) == wt_digest:
            continue
        entries.append((path, wt_mode, wt_digest))
    entries.sort(key=lambda item: item[0])
    return entries


def committed_manifest(root, base, head):
    return manifest_digest(base, committed_entries(root, base, head))


def working_tree_manifest(root, base):
    return manifest_digest(base, working_tree_entries(root, base))


def range_manifest(root, base, head, *, dirty=False):
    return working_tree_manifest(root, base) if dirty else committed_manifest(root, base, head)


def attach_manifest(core, root, record):
    base, head = record.get("base"), record.get("head")
    if (record.get("dirty") is not True or record.get("candidate_sha256")
            or record.get("delta_from") or record.get("resolves")
            or core._has_range_diff(record) or not base or not head):
        return
    if core._review_commit(root, "HEAD") != head:
        return
    try:
        wt_digest = working_tree_manifest(root, base)
        head_digest = committed_manifest(root, base, head)
    except (ManifestError, OSError):
        return
    if wt_digest != head_digest:
        record["candidate_manifest_sha256"] = wt_digest


def _dirty_row_blocks_manifest(core, row):
    if row.get("dirty") is not True or row.get("candidate_sha256"):
        return False
    nonblocking = core._sibling_module("orch_review_policy").REVIEW_NONBLOCKING_CLASSES
    classes = row.get("finding_classes") or {}
    return (
        "unexecuted" in row
        or row.get("result") != "clean"
        or row.get("cap_decision") == "close-and-redesign"
        or not isinstance(classes, dict)
        or any(kind not in nonblocking for kind in classes)
    )


def _blocked_by_dirty_review(core, rows, index, base, digest):
    for other_index, other in enumerate(rows):
        if other_index == index or not _dirty_row_blocks_manifest(core, other):
            continue
        if other.get("base") not in (None, base):
            continue
        if other_index > index:
            return "later dirty review has unresolved findings"
        other_digest = other.get("candidate_manifest_sha256")
        if not valid_digest(other_digest) or hmac.compare_digest(other_digest, digest):
            return "unresolved dirty review findings on this candidate"
    return None


def _manifest_mismatch(core, row, base, head, digest):
    if row.get("base") != base:
        return "review base differs from the landing base"
    if row.get("head") == head:
        return "recorded at the landing head"
    stored = row.get("candidate_manifest_sha256")
    if not valid_digest(stored) or not core._review_row_shape(row):
        return "malformed candidate manifest"
    nonblocking = core._sibling_module("orch_review_policy").REVIEW_NONBLOCKING_CLASSES
    classes = row.get("finding_classes") or {}
    if (row.get("dirty") is not True or row.get("result") != "clean"
            or "unexecuted" in row or row.get("resolves")
            or row.get("role") != "reviewer" or row.get("_implementer_run")
            or row.get("cap_decision") or "delta_from" in row
            or core._has_range_diff(row)
            or not isinstance(classes, dict) or any(kind not in nonblocking for kind in classes)):
        return "requires a full clean independent review"
    if not hmac.compare_digest(stored, digest):
        return "committed tree differs from the reviewed working tree"
    return None


def bind_manifest(core, root, rows, base, head):
    """Project matching dirty-tree manifest rows onto the target commit in memory."""
    bound = list(rows)
    clean_reason = None
    if core._git(root, "--no-replace-objects", "merge-base", "--is-ancestor", base, head)[0] != 0:
        reason = "landing base is not an ancestor of landing head"
    else:
        try:
            digest = committed_manifest(root, base, head)
        except (ManifestError, OSError):
            reason = "could not verify committed tree"
        else:
            reason = None
            for i, row in enumerate(rows):
                if "candidate_manifest_sha256" in row and not row.get("candidate_sha256"):
                    row_reason = _manifest_mismatch(core, row, base, head, digest)
                    if not row_reason:
                        row_reason = _blocked_by_dirty_review(core, rows, i, base, digest)
                    if not row_reason:
                        bound[i] = dict(row, head=head, dirty=False, _manifest_bound=True)
                    else:
                        reason = row_reason
                        if row.get("result") == "clean":
                            clean_reason = row_reason
    display = clean_reason or reason
    if display and rows and any("candidate_manifest_sha256" in row for row in rows) and bound == rows:
        print(f"manifest not applied: {display}")
    return bound
