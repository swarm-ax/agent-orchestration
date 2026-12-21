"""Pure-Git PR lineage metrics, sibling+base deps fingerprinting, guard, and blob carry-over."""

from collections.abc import Mapping
import hashlib
import json
import os
import posixpath
import re
import subprocess

MONOLITH_LOC = 600
MONOLITH_RATIO = 0.5
MIN_BLOCKED_DEPTH = 2
_MAX_SAFE_INT = (1 << 53) - 1
_GIT_TIMEOUT_S = 10

_STANDARD_GENERATED_RE = re.compile(
    r"(?:^|/)(?:go\.sum|[^/]*-lock\.[^/]+|[^/]+\.lock(?:file)?|"
    r"[^/]+\.pb\.[^/]+|[^/]+\.generated\.[^/]+|[^/]+\.min\.[^/]+|[^/]+\.snap)$",
    re.IGNORECASE,
)
_NON_PROD_PATH_RE = re.compile(
    r"(?:^|/)(?:docs?|tests?|__tests__|specs?)(?:/|$)"
    r"|(?:^|/)test_[^/]*\.py$"
    r"|(?:_test|\.(?:test|spec))\.[^/]+$"
    r"|\.(?:md|rst|txt)$",
    re.IGNORECASE,
)
_DRIVE_PREFIX_RE = re.compile(r"^[A-Za-z]:")


def is_degraded() -> bool:
    """Return True when running in explicit no-daemon or pure-Python degraded mode."""
    return os.environ.get("AO_NO_DAEMON") == "1" or os.environ.get("AO_ENGINE") == "python"


def is_standard_generated_file(path: str) -> bool:
    """Match standard lockfiles and generated artifacts excluded from lineage tracking."""
    return bool(_STANDARD_GENERATED_RE.search(path))


def is_prod_file(path: str) -> bool:
    """Return True when path is treated as production code rather than generated, docs, or tests."""
    return not is_standard_generated_file(path) and not _NON_PROD_PATH_RE.search(path)


def _is_safe_relative_path(file_path: str) -> bool:
    if (
        not isinstance(file_path, str)
        or not file_path
        or file_path.startswith("/")
        or _DRIVE_PREFIX_RE.match(file_path)
        or "\0" in file_path
        or "\\" in file_path
    ):
        return False
    return not any(part in ("", ".", "..") for part in file_path.split("/"))


def _require_safe_ref(ref: str, name: str) -> str:
    if (
        not isinstance(ref, str)
        or not ref
        or ref.startswith("-")
        or any(ord(ch) < 32 or ch == "\x7f" for ch in ref)
    ):
        raise ValueError(f"invalid {name} ref")
    return ref


def _run_git(root, args: list[str]) -> subprocess.CompletedProcess:
    try:
        return subprocess.run(
            ["git", "--no-replace-objects", *args],
            cwd=root,
            capture_output=True,
            timeout=_GIT_TIMEOUT_S,
        )
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise ValueError(f"git command failed: {exc}") from exc


def _require_non_negative_int(value, name: str) -> int:
    if not isinstance(value, int) or isinstance(value, bool) or value < 0 or value > _MAX_SAFE_INT:
        raise ValueError(f"{name} must be a non-negative safe integer")
    return value


def _require_unit_ratio(value, name: str) -> float:
    if (
        not isinstance(value, (int, float))
        or isinstance(value, bool)
        or value != value
        or value < 0
        or value > 1
    ):
        raise ValueError(f"{name} must be a finite number in [0, 1]")
    return float(value)


def effective_tracked_files(prod_files, all_files=None) -> list[str]:
    """Return sorted prod files, or non-generated all_files when prod_files is empty."""
    prod = sorted({p for p in prod_files if isinstance(p, str) and p})
    if prod:
        return prod
    return sorted({
        p for p in (all_files or ())
        if isinstance(p, str) and p and not is_standard_generated_file(p)
    })


def _parse_ls_tree_z(raw: bytes) -> list[tuple[str, str, str]]:
    entries = []
    for record in raw.split(b"\0"):
        if not record:
            continue
        meta, sep, name_bytes = record.partition(b"\t")
        if not sep:
            raise ValueError("malformed git ls-tree output")
        parts = meta.split(b" ")
        if len(parts) != 3:
            raise ValueError("malformed git ls-tree entry")
        entries.append((parts[1].decode("ascii"), parts[2].decode("ascii"), name_bytes.decode("utf-8", "surrogateescape")))
    return entries


def _base_tree_oid(root, base: str, parent_dir: str) -> str:
    spec = f"{base}^{{tree}}" if not parent_dir else f"{base}:{parent_dir}"
    proc = _run_git(root, ["rev-parse", "--verify", "--quiet", spec])
    if proc.returncode == 0:
        oid = proc.stdout.decode("ascii").strip()
        kind = _run_git(root, ["cat-file", "-t", oid])
        if kind.returncode != 0 or kind.stdout.decode("ascii").strip() != "tree":
            raise ValueError(f"base path is not a tree: {spec}")
        return oid
    check_base = _run_git(root, ["rev-parse", "--verify", "--quiet", f"{base}^{{commit}}"])
    if check_base.returncode != 0:
        raise ValueError(f"invalid base commit: {base}")
    return "<absent>"


def compute_deps_fingerprint(root, head: str, file_path: str, *, base: str | None = None) -> str:
    """Compute a deterministic SHA-256 fingerprint over sibling blobs at head and optional base tree OID."""
    if not _is_safe_relative_path(file_path):
        raise ValueError(f"unsafe relative path: {file_path!r}")
    head_ref = _require_safe_ref(head, "head")
    base_ref = _require_safe_ref(base, "base") if base is not None else None

    parent_dir = posixpath.dirname(file_path)
    target_name = posixpath.basename(file_path)
    tree_spec = head_ref if not parent_dir else f"{head_ref}:{parent_dir}"
    proc = _run_git(root, ["ls-tree", "-z", tree_spec])
    if proc.returncode != 0:
        raise ValueError(f"cannot read directory tree for {file_path} at {head_ref}")

    siblings = [
        [name, blob_sha]
        for obj_type, blob_sha, name in _parse_ls_tree_z(proc.stdout)
        if obj_type in ("blob", "tree") and name != target_name
    ]
    siblings.sort(key=lambda pair: (pair[0].encode("utf-16-be", "surrogatepass"), pair[1]))

    payload: list = [file_path, siblings]
    if base_ref is not None:
        payload.append(_base_tree_oid(root, base_ref, parent_dir))
    encoded = json.dumps(payload, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hashlib.sha256(encoded).hexdigest()


def collect_lineage_metrics(root, base: str, head: str) -> dict:
    """Collect changed file lists and effective LOC between base and head."""
    base_ref = _require_safe_ref(base, "base")
    head_ref = _require_safe_ref(head, "head")
    proc = _run_git(root, ["diff", "--numstat", "-z", "--no-renames", base_ref, head_ref])
    if proc.returncode != 0:
        raise ValueError(f"cannot compute lineage diff for {base_ref}..{head_ref}")

    loc_by_file: dict[str, int] = {}
    for record in proc.stdout.split(b"\0"):
        if not record:
            continue
        fields = record.split(b"\t", 2)
        if len(fields) != 3:
            raise ValueError("malformed git diff --numstat output")
        added_b, deleted_b, path_b = fields
        path = path_b.decode("utf-8", "surrogateescape")
        if not path:
            continue
        added = 0 if added_b == b"-" else int(added_b)
        deleted = 0 if deleted_b == b"-" else int(deleted_b)
        loc_by_file[path] = loc_by_file.get(path, 0) + added + deleted

    raw_all = sorted(loc_by_file)
    prod_files = [path for path in raw_all if is_prod_file(path)]
    all_files = [path for path in raw_all if not is_standard_generated_file(path)]
    prod_loc = sum(loc_by_file[path] for path in prod_files)
    tracked = effective_tracked_files(prod_files, all_files)
    effective_loc = prod_loc if prod_files else sum(loc_by_file[path] for path in tracked)
    return {
        "prod_files": prod_files,
        "all_files": all_files,
        "prod_loc": prod_loc,
        "effective_loc": effective_loc,
    }


def evaluate_lineage_guard(
    depth: int,
    effective_loc: int,
    parent_loc: int | None,
    *,
    monolith_loc: int = MONOLITH_LOC,
    monolith_ratio: float = MONOLITH_RATIO,
    min_blocked_depth: int = MIN_BLOCKED_DEPTH,
) -> dict:
    """Evaluate the v3+ unsplit monolith lineage guard."""
    depth_val = _require_non_negative_int(depth, "depth")
    loc_val = _require_non_negative_int(effective_loc, "effective_loc")
    mono_loc = _require_non_negative_int(monolith_loc, "monolith_loc")
    min_depth = _require_non_negative_int(min_blocked_depth, "min_blocked_depth")
    mono_ratio = _require_unit_ratio(monolith_ratio, "monolith_ratio")
    if parent_loc is None:
        return {"allow": True}
    parent_val = _require_non_negative_int(parent_loc, "parent_loc")
    if depth_val >= min_depth and loc_val > mono_loc and loc_val > mono_ratio * parent_val:
        return {
            "allow": False,
            "reason": "lineage-split-required",
            "depth": depth_val,
            "effective_loc": loc_val,
            "parent_loc": parent_val,
        }
    return {"allow": True}


def _head_blob_map(root, head_ref: str) -> dict[str, str] | None:
    proc = _run_git(root, ["ls-tree", "-r", "-z", head_ref])
    if proc.returncode != 0:
        return None
    try:
        return {
            name: blob_sha
            for obj_type, blob_sha, name in _parse_ls_tree_z(proc.stdout)
            if obj_type == "blob"
        }
    except ValueError:
        return None


def _verify_blob_oids(root, oids: set[str]) -> set[str]:
    if not oids:
        return set()
    query = ("\n".join(sorted(oids)) + "\n").encode("ascii", "ignore")
    try:
        proc = subprocess.run(
            ["git", "--no-replace-objects", "cat-file", "--batch-check"],
            cwd=root,
            input=query,
            capture_output=True,
            timeout=_GIT_TIMEOUT_S,
        )
    except (OSError, subprocess.TimeoutExpired):
        return set()
    if proc.returncode != 0:
        return set()
    verified: set[str] = set()
    for line in proc.stdout.decode("ascii", "ignore").splitlines():
        parts = line.split(" ")
        if len(parts) >= 2 and parts[1] == "blob":
            verified.add(parts[0])
    return verified


def collapse_certified_blobs(
    root,
    head: str,
    paths,
    prior_blobs,
    *,
    base: str | None = None,
) -> tuple[list[str], list[str]]:
    """Split paths into (certified, uncertified) by verifying current blob SHA and deps fingerprint."""
    if isinstance(paths, (str, bytes, bytearray)) or not isinstance(paths, (list, tuple)):
        return [], []
    path_list = list(paths)
    if is_degraded() or not path_list or not isinstance(prior_blobs, Mapping):
        return [], path_list
    try:
        head_ref = _require_safe_ref(head, "head")
        resolved = _run_git(root, ["rev-parse", "--verify", "--quiet", f"{head_ref}^{{commit}}"])
    except ValueError:
        return [], path_list
    if resolved.returncode != 0:
        return [], path_list
    pinned_head = resolved.stdout.decode("ascii", "ignore").strip()
    if not pinned_head:
        return [], path_list

    try:
        blob_map = _head_blob_map(root, pinned_head)
    except ValueError:
        return [], path_list
    if blob_map is None:
        return [], path_list

    candidates: list[tuple[str, Mapping, str]] = []
    candidate_oids: set[str] = set()
    for path in path_list:
        if not isinstance(path, str) or not _is_safe_relative_path(path):
            continue
        prior = prior_blobs.get(path)
        if (
            not isinstance(prior, Mapping)
            or not isinstance(prior.get("blob_sha"), str)
            or not prior["blob_sha"]
            or not isinstance(prior.get("deps_fingerprint"), str)
            or not prior["deps_fingerprint"]
        ):
            continue
        current_sha = blob_map.get(path)
        if current_sha == prior["blob_sha"]:
            candidates.append((path, prior, current_sha))
            candidate_oids.add(current_sha)

    try:
        verified_oids = _verify_blob_oids(root, candidate_oids)
    except ValueError:
        return [], path_list
    certified_set: set[str] = set()
    for path, prior, current_sha in candidates:
        if current_sha not in verified_oids:
            continue
        try:
            current_fp = compute_deps_fingerprint(root, pinned_head, path, base=base)
        except ValueError:
            continue
        if current_fp == prior["deps_fingerprint"]:
            certified_set.add(path)

    certified: list[str] = []
    uncertified: list[str] = []
    for path in path_list:
        if isinstance(path, str) and path in certified_set:
            certified.append(path)
        else:
            uncertified.append(path)
    return certified, uncertified
