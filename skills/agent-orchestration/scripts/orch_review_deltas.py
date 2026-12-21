"""Git ranges and finding requirements for review deltas."""

import os
from pathlib import Path
import re
import subprocess
import tempfile


def _front_matter(text):
    lines = text.removeprefix("\ufeff").splitlines(keepends=True)
    if lines[:1] not in (["---\n"], ["---"]):
        return ()
    for i, line in enumerate(lines[1:], 1):
        if line.rstrip("\n") == "---":
            return tuple(lines[:i + 1])
    return tuple(lines)


def _front_matter_issue(core, repo_dir, path, before, after):
    sections = []
    for blob in (before, after):
        try:
            rc, content = core._git(repo_dir, "--no-replace-objects", "cat-file", "blob", blob)
        except UnicodeError:
            return f"{path} (unreadable front matter)"
        if rc:
            return f"{path} (unreadable front matter)"
        sections.append(_front_matter(content))
    old, new = sections
    if old == new:
        return None
    changed = set(old) ^ set(new)
    keys = sorted({match[1] for line in changed if (match := re.match(r"^([\w.-]+):", line))})
    return f"{path} (front matter: {', '.join(keys)})" if keys else f"{path} (front matter)"


def _non_text_delta(core, repo_dir, prior, head, paths):
    rc, diff = core._git(repo_dir, "--no-replace-objects", "diff", "--raw", "-z", "--no-renames", "--no-abbrev",
                        "--no-ext-diff", "--ignore-submodules=none", prior, head, "--")
    if rc:
        return [f"unreadable range {prior}..{head}"]
    changes = iter(diff.rstrip("\0").split("\0") if diff else ())
    outside, modified = [], []
    for header, path in zip(changes, changes):
        old, new, before, after, _ = header[1:].split()
        if (old not in ("000000", "100644") or new != "100644"
                or not any(path.startswith(entry) if entry.endswith("/") else path == entry for entry in paths)):
            outside.append(path)
        elif old != "000000":
            modified.append((path, before, after))
    if not diff:
        return outside
    rc, stats = core._git(repo_dir, "--no-replace-objects", "diff", "--numstat", "-z", "--no-renames",
                         "--no-ext-diff", "--no-textconv", prior, head, "--")
    if rc:
        return [f"unreadable text statistics for {prior}..{head}"]
    binary = {entry[4:] for entry in stats.split("\0") if entry.startswith("-\t-\t")}
    metadata = [issue for path, before, after in modified
                if path not in binary and (issue := _front_matter_issue(core, repo_dir, path, before, after))]
    return [*outside, *sorted(binary.difference(outside)), *metadata]


def _review_delta_history(earlier_rows, base, predecessor):
    """Walk explicit review edges in ledger order without borrowing later evidence."""
    ranges = {(base, predecessor)}
    history = []
    for row in reversed(earlier_rows):
        examined = row.get("base"), row.get("head")
        if examined not in ranges or row.get("dirty") is not False:
            continue
        history.append(row)
        if delta := row.get("delta_from"):
            ranges.add((examined[0], delta))
        if row.get("scope") == "merge-resolution" and row.get("result") == "clean":
            ranges.add((row.get("old_base"), row.get("old_head")))
    return ranges, history


def _delta_commits(core, repo_dir, start, end):
    if not repo_dir or start == end or not all(
        isinstance(sha, str) and core.COMMIT_SHA.fullmatch(sha) for sha in (start, end)
    ):
        return set()
    rc, commits = core._git(repo_dir, "--no-replace-objects", "rev-list", "--ancestry-path", f"{start}..{end}")
    if rc:
        fetch = core.shlex.join(("git", "-C", repo_dir, "fetch", "--all"))
        raise ValueError(f"restore the Git history for delta {start}..{end} with {fetch} and retry")
    return set(commits.splitlines())


def _is_automatic_merge(core, repo_dir, sha, merge_checks):
    if merge_checks is not None and sha in merge_checks:
        return merge_checks[sha]
    merge_review = core._sibling_module("orch_merge_review")
    try:
        ok = merge_review._remerge_empty(core, repo_dir, sha)
    except ValueError:
        ok = False
    if merge_checks is not None:
        merge_checks[sha] = ok
    return ok


def _reaches_via_auto_merges(core, repo_dir, old_head, target_parent, merge_checks):
    if old_head == target_parent:
        return True
    if not (isinstance(old_head, str) and core.COMMIT_SHA.fullmatch(old_head)):
        return False
    rc, output = core._git(repo_dir, "--no-replace-objects", "rev-list", "--first-parent",
                           "--parents", "--reverse", f"{old_head}..{target_parent}")
    if rc or not output:
        return False
    prior = old_head
    for line in output.splitlines():
        commit, *parents = line.split()
        if len(parents) != 2 or parents[0] != prior:
            return False
        if not _is_automatic_merge(core, repo_dir, commit, merge_checks):
            return False
        prior = commit
    return prior == target_parent


def _changed_paths(core, repo_dir, start, end, path_cache=None):
    key = start, end
    if path_cache is not None and key in path_cache:
        return path_cache[key]
    if not all(isinstance(sha, str) and core.COMMIT_SHA.fullmatch(sha) for sha in key):
        paths = None
    elif start == end:
        paths = frozenset()
    else:
        try:
            res = subprocess.run(
                ["git", "--no-replace-objects", "diff", "--name-only", "-z", "--no-renames",
                 "--no-ext-diff", "--no-textconv", "--ignore-submodules=none", start, end, "--"],
                cwd=repo_dir, capture_output=True,
            )
        except (OSError, subprocess.SubprocessError):
            paths = None
        else:
            paths = frozenset(p for p in res.stdout.split(b"\x00") if p) if res.returncode == 0 else None
    if path_cache is not None:
        path_cache[key] = paths
    return paths


def _fix_range_paths(core, repo_dir, fix_ranges, path_cache=None):
    if not fix_ranges:
        return None
    paths = set()
    for start, end in fix_ranges:
        changed = _changed_paths(core, repo_dir, start, end, path_cache)
        if changed is None:
            return None
        paths.update(changed)
    return frozenset(paths)


def _edge_dropped_paths(repo_dir, parent, commit, edge_cache=None):
    key = parent, commit
    if edge_cache is not None and key in edge_cache:
        return edge_cache[key]
    try:
        res = subprocess.run(
            ["git", "--no-replace-objects", "diff-tree", "-r", "--no-commit-id", "--name-only",
             "-z", "--no-renames", "--diff-filter=DT", "--ignore-submodules=none", parent, commit],
            cwd=repo_dir, capture_output=True,
        )
    except (OSError, subprocess.SubprocessError):
        dropped = None
    else:
        dropped = frozenset(p for p in res.stdout.split(b"\x00") if p) if res.returncode == 0 else None
    if edge_cache is not None:
        edge_cache[key] = dropped
    return dropped


def _prefix_dropped_paths(repo_dir, start, target_parent, parents_of, lineage, edge_cache=None):
    dropped = set()
    stack = [target_parent]
    seen = {start}
    while stack:
        commit = stack.pop()
        if commit in seen:
            continue
        seen.add(commit)
        for parent in parents_of.get(commit, ()):
            if parent in lineage:
                edge = _edge_dropped_paths(repo_dir, parent, commit, edge_cache)
                if edge is None:
                    return None
                dropped.update(edge)
                stack.append(parent)
    return frozenset(dropped)


def _merge_touched_paths(core, repo_dir, sha, merge_details=None):
    if merge_details is not None and sha in merge_details:
        return merge_details[sha]
    touched = _compute_merge_touched_paths(core, repo_dir, sha)
    if merge_details is not None:
        merge_details[sha] = touched
    return touched


def _compute_merge_touched_paths(core, repo_dir, sha):
    rc, output = core._git(repo_dir, "--no-replace-objects", "rev-parse",
                           f"{sha}^1", f"{sha}^2", f"{sha}^{{tree}}", f"{sha}^1^{{tree}}")
    objects_rc, objects = core._git(repo_dir, "rev-parse", "--path-format=absolute", "--git-path", "objects")
    ids = output.split()
    objects = objects.rstrip("\n")
    if (rc or len(ids) != 4 or not all(core.COMMIT_SHA.fullmatch(value) for value in ids)
            or objects_rc or not os.path.isabs(objects) or "\n" in objects):
        return None
    first, second, recorded, first_tree = ids
    object_format = "sha256" if len(recorded) == 64 else "sha1"
    env = {key: value for key, value in os.environ.items() if not key.startswith("GIT_")}
    env.update(GIT_CONFIG_NOSYSTEM="1", GIT_CONFIG_GLOBAL=os.devnull, GIT_ATTR_NOSYSTEM="1")
    try:
        with tempfile.TemporaryDirectory(prefix="orch-merge-check-") as directory:
            subprocess.run(
                ["git", "init", "--bare", "--quiet", "--template=", f"--object-format={object_format}"],
                cwd=directory, env=env, capture_output=True, check=True,
            )
            git_dir = Path(directory)
            (git_dir / "info").mkdir(exist_ok=True)
            (git_dir / "info/attributes").write_text("* merge=text\n", encoding="utf-8")
            (git_dir / "objects/info/alternates").write_text(objects + "\n", encoding="utf-8")
            merged = subprocess.run(
                ["git", "--no-replace-objects", "merge-tree", "--write-tree",
                 "--name-only", "--no-messages", "-z", first, second],
                cwd=directory, env=env, capture_output=True,
            )
            if merged.returncode not in (0, 1):
                return None
            parts = merged.stdout.split(b"\x00")
            if not parts:
                return None
            try:
                merged_tree = parts[0].decode("ascii")
            except UnicodeDecodeError:
                return None
            if not core.COMMIT_SHA.fullmatch(merged_tree):
                return None
            touched = {p for p in parts[1:] if p}
            diff_res = subprocess.run(
                ["git", "--no-replace-objects", "diff-tree", "-r", "--no-commit-id", "--name-only",
                 "-z", "--no-renames", "--ignore-submodules=none", merged_tree, recorded],
                cwd=directory, env=env, capture_output=True,
            )
            del_res = subprocess.run(
                ["git", "--no-replace-objects", "diff-tree", "-r", "--no-commit-id", "--name-only",
                 "-z", "--no-renames", "--diff-filter=DT", "--ignore-submodules=none", first_tree, merged_tree],
                cwd=directory, env=env, capture_output=True,
            )
            if diff_res.returncode != 0 or del_res.returncode != 0:
                return None
            touched.update(p for p in diff_res.stdout.split(b"\x00") if p)
            touched.update(p for p in del_res.stdout.split(b"\x00") if p)
            return frozenset(touched)
    except (OSError, subprocess.SubprocessError):
        return None


def _commits_preserved(core, repo_dir, start, end, merge_checks=None, reviewed_merges=None, *,
                       fix_ranges=(), merge_details=None, path_cache=None, edge_drops=None):
    if not repo_dir or not all(isinstance(sha, str) and core.COMMIT_SHA.fullmatch(sha) for sha in (start, end)):
        return False
    if start == end:
        return bool(core._review_commit(repo_dir, start))
    rc, output = core._git(repo_dir, "--no-replace-objects", "rev-list", "--ancestry-path", "--parents",
                            f"{start}..{end}")
    if rc or not output:
        return False
    rows = [line.split() for line in output.splitlines()]
    parents_of = {row[0]: row[1:] for row in rows}
    lineage = {start, *parents_of}
    fix_paths = None
    for sha, *parents in rows:
        if len(parents) == 1:
            continue
        if len(parents) != 2:
            return False
        if _is_automatic_merge(core, repo_dir, sha, merge_checks):
            continue
        if not (reviewed_merges and parents[0] in lineage and parents[1] not in lineage):
            return False
        matched = any(
            res_base == parents[1]
            and _reaches_via_auto_merges(core, repo_dir, old_head, parents[0], merge_checks)
            for res_base, old_head in reviewed_merges.get(sha, ())
        )
        if not matched:
            return False
        if fix_paths is None:
            fix_paths = _fix_range_paths(core, repo_dir, fix_ranges, path_cache)
        if not fix_paths:
            return False
        touched = _merge_touched_paths(core, repo_dir, sha, merge_details)
        if touched is None or fix_paths & touched:
            return False
        dropped = _prefix_dropped_paths(repo_dir, start, parents[0], parents_of, lineage, edge_drops)
        if dropped is None or fix_paths & dropped:
            return False
    return True


def _delta_diff_status(core, repo_dir, start, end):
    return core._git(repo_dir, "--no-replace-objects", "diff", "--quiet", "--no-ext-diff", "--no-textconv",
                     "--ignore-submodules=none", start, end, "--")[0]


def _blob_bytes(repo_dir, oid):
    if set(oid) == {ord("0")}:
        return b""
    try:
        res = subprocess.run(
            ["git", "--no-replace-objects", "cat-file", "blob", oid.decode("ascii")],
            cwd=repo_dir, capture_output=True,
        )
    except (OSError, subprocess.SubprocessError, UnicodeDecodeError):
        return None
    return res.stdout if res.returncode == 0 else None


def _decoded_norm(data, encoding="utf-8"):
    try:
        return "".join(data.decode(encoding).split())
    except UnicodeDecodeError:
        return None


def _blobs_match_non_substantive(old_data, new_data):
    if b"\x00" in old_data or b"\x00" in new_data:
        return False
    old_u, new_u = _decoded_norm(old_data), _decoded_norm(new_data)
    if old_u is not None and new_u is not None:
        return old_u == new_u
    old_l, new_l = _decoded_norm(old_data, "latin-1"), _decoded_norm(new_data, "latin-1")
    return old_l == new_l or (old_l if old_u is None else old_u) == (new_l if new_u is None else new_u)


def _substantive_changed_paths(core, repo_dir, start, end, *, candidates=None):
    if candidates is not None and not candidates:
        return frozenset()
    if not repo_dir or not all(isinstance(sha, str) and core.COMMIT_SHA.fullmatch(sha) for sha in (start, end)):
        return None
    if start == end:
        return frozenset()
    try:
        res = subprocess.run(
            ["git", "--no-replace-objects", "diff", "--raw", "-z", "--no-renames", "--no-abbrev",
             "--no-ext-diff", "--ignore-submodules=none", start, end, "--"],
            cwd=repo_dir, capture_output=True,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if res.returncode != 0:
        return None
    if not res.stdout:
        return frozenset()
    tokens = iter(res.stdout.rstrip(b"\x00").split(b"\x00"))
    substantive = set()
    for header, path in zip(tokens, tokens):
        if candidates is not None and path not in candidates:
            continue
        parts = header[1:].split()
        if len(parts) < 5:
            return None
        old_mode, new_mode, old_oid, new_oid = parts[:4]
        if old_oid == new_oid:
            continue
        if old_mode in (b"160000", b"120000") or new_mode in (b"160000", b"120000"):
            substantive.add(path)
            continue
        old_data = _blob_bytes(repo_dir, old_oid)
        new_data = _blob_bytes(repo_dir, new_oid)
        if old_data is None or new_data is None:
            return None
        if not _blobs_match_non_substantive(old_data, new_data):
            substantive.add(path)
    return frozenset(substantive)


def _ancestry_merges(core, repo_dir, start, end):
    if not repo_dir or not all(isinstance(sha, str) and core.COMMIT_SHA.fullmatch(sha) for sha in (start, end)):
        return None
    if start == end:
        return ()
    rc, output = core._git(
        repo_dir, "--no-replace-objects", "rev-list", "--ancestry-path", "--parents", "--topo-order", "--reverse",
        f"{start}..{end}",
    )
    if rc:
        return None
    if not output:
        return ()
    entries = [line.split() for line in output.splitlines()]
    lineage = {start, *(entry[0] for entry in entries)}
    return tuple(
        (sha, tuple(parents), any(parent not in lineage for parent in parents))
        for sha, *parents in entries
        if len(parents) > 1
    )


def _merge_is_reviewed(core, merge_sha, parents, verified, options, *, external=True, base=None, head=None):
    if external:
        if len(parents) != 2:
            return False
        merge_review = core._sibling_module("orch_merge_review")
        return any(
            prior.get("head") == merge_sha and prior.get("base") == parents[1]
            and merge_review._merge_evidence_ok(core, prior, options, prior.get("_cap_round", 1))
            for prior in verified
        )
    if merge_sha != head or not base:
        return False
    return any(
        prior.get("base") == base and prior.get("head") == merge_sha
        and not prior.get("delta_from") and not core._has_range_diff(prior)
        and prior.get("dirty") is False and not prior.get("_implementer_run")
        and "unexecuted" not in prior and core._review_row_shape(prior)
        and prior.get("result") == "clean"
        for prior in verified
    )


def _delta_resolution_issue(core, repo_dir, row, target, verified, options, *, delta_commits=None):
    base, head, delta = row.get("base"), row.get("head"), row.get("delta_from")
    t_base, t_head = target.get("base"), target.get("head")
    if not repo_dir or not all(
        isinstance(sha, str) and core.COMMIT_SHA.fullmatch(sha) for sha in (base, head, delta, t_base, t_head)
    ):
        return None
    merges = _ancestry_merges(core, repo_dir, t_head, head)
    if merges is None:
        return f"cannot verify merge history for {t_head}..{head}"
    if not merges:
        return None
    if delta_commits is None:
        try:
            delta_commits = _delta_commits(core, repo_dir, delta, head)
        except ValueError:
            return f"cannot read delta {delta}..{head}"
    encloses_target = t_head in delta_commits
    unreviewed = [
        sha for sha, parents, external in merges
        if sha in delta_commits and (external or not encloses_target)
        and not _merge_is_reviewed(
            core, sha, parents, verified, options, external=external, base=base, head=head,
        )
    ]
    if unreviewed:
        return f"delta {delta}..{head} spans unreviewed merge {unreviewed[-1]}"
    pre_delta_merges = [sha for sha, _, _ in merges if sha not in delta_commits]
    if not pre_delta_merges:
        return None
    target_paths = _changed_paths(core, repo_dir, t_base, t_head)
    if target_paths is None:
        return f"cannot read changed paths for {t_base}..{t_head}"
    if not target_paths:
        return f"delta {delta}..{head} lacks substantive evidence for pre-merge finding"
    remaining = target_paths
    for start in dict.fromkeys((delta, *pre_delta_merges, t_head)):
        substantive = _substantive_changed_paths(core, repo_dir, start, head, candidates=remaining)
        if substantive is None:
            return f"cannot read substantive changes for {start}..{head}"
        remaining = remaining & substantive
        if not remaining:
            return f"delta {delta}..{head} does not substantively cover pre-merge finding"
    return None


def _delta_resolution_issues(core, repo_dir, row, blocking, verified, options):
    try:
        delta_commits = _delta_commits(core, repo_dir, row["delta_from"], row["head"])
    except ValueError:
        delta_commits = None
    return [
        (target, issue) for target in blocking
        if (issue := _delta_resolution_issue(
            core, repo_dir, row, target, verified, options, delta_commits=delta_commits,
        ))
    ]


def _filter_delta_resolutions(core, repo_dir, row, earlier, checked, options):
    resolves = row["resolves"]
    if not resolves:
        return resolves
    blocks_landing = core._sibling_module("orch_review_policy").blocks_landing
    blocking = {target_run for target_run in resolves if blocks_landing(core, *earlier[target_run], options)}
    if not blocking:
        return resolves
    if _delta_diff_status(core, repo_dir, row["delta_from"], row["head"]) != 1:
        return [target_run for target_run in resolves if target_run not in blocking]
    issues = _delta_resolution_issues(core, repo_dir, row, [earlier[run][0] for run in blocking], checked, options)
    rejected = {core._runs.key(target["run_id"]) for target, _ in issues}
    return [run for run in resolves if core._runs.key(run) not in rejected] if rejected else resolves


def _same_tree_successor(core, repo_dir, start, end):
    return start == end or (
        core._git(repo_dir, "--no-replace-objects", "merge-base", "--is-ancestor", start, end)[0] == 0
        and _delta_diff_status(core, repo_dir, start, end) == 0
    )


def _intermediate_delta_ranges(core, repo_dir, rows, base, start, end):
    candidates = {row.get("head") for row in rows if row.get("base") == base and row.get("dirty") is False
                  and row.get("head") not in (start, end) and row.get("result") in core.REVIEW_RESULTS[1:]}
    if not candidates:
        return set()
    return {(base, sha) for sha in candidates.intersection(_delta_commits(core, repo_dir, start, end))}


class _DeltaEvidence:
    """Index review rows and cache each Git span for one evidence walk."""

    def __init__(self, core, repo_dir, rows, options, errors, qualifies_fix=None, *, verified_fixes=()):
        self.core = core
        self.repo_dir = repo_dir
        self.options = options
        self.verified = [(n, row) for n, row in rows if n not in errors]
        self.findings = {}
        self.verified_findings = {}
        self.targets = {}
        self.fixes = {}
        self.commits = {}
        self.contained = {}
        self.intermediate = {}
        self.qualification = {}
        self.merge_checks = {}
        self.merge_details = {}
        self.edge_drops = {}
        self.path_cache = {}
        self.reviewed_merges = {}
        self.preserved_spans = {}
        self.qualifies_fix = qualifies_fix
        self.verified_fixes = frozenset(verified_fixes)
        for n, row in rows:
            self._index(n, row, n not in errors)

    def _index(self, n, row, verified):
        base, head = row.get("base"), row.get("head")
        if row.get("dirty") is False and row.get("result") in self.core.REVIEW_RESULTS[1:]:
            self.findings.setdefault(base, {}).setdefault(head, n)
            if verified:
                self.verified_findings.setdefault(base, {}).setdefault(head, n)
                if self.core._review_rounds._resolution_target(self.core, row):
                    self.targets[row["run_id"]] = (n, base, head)
        if (verified and self.qualifies_fix and row.get("delta_from") and row.get("resolves")
                and not row.get("_implementer_run")
                and self.core._review_rounds._resolution_source_ready(self.core, row, n, self.options)):
            self.fixes.setdefault(base, {}).setdefault(head, []).append((n, row))
        if (verified and row.get("scope") == "merge-resolution" and row.get("result") == "clean"
                and row.get("dirty") is False and not row.get("_implementer_run")
                and row.get("old_head") and head):
            self.reviewed_merges.setdefault(head, set()).add((base, row["old_head"]))

    def _commits(self, start, end):
        key = start, end
        if key not in self.commits:
            self.commits[key] = _delta_commits(self.core, self.repo_dir, *key)
        return self.commits[key]

    def intermediate_ranges(self, base, start, end, *, before=None, verified=False):
        if not self.repo_dir:
            return set()
        key = base, start, end, verified
        if key not in self.intermediate:
            findings = (self.verified_findings if verified else self.findings).get(base, {})
            ends = {start, end}
            heads = self._commits(start, end).intersection(findings) - ends if findings.keys() - ends else ()
            self.intermediate[key] = [(head, findings[head]) for head in heads]
        return {(base, head) for head, n in self.intermediate[key] if before is None or n < before}

    def qualifies(self, n, row, *, enclosing=None, optional=False):
        key = n, enclosing, optional
        if key not in self.qualification:
            self.qualification[key] = bool(
                self.qualifies_fix and not row.get("_implementer_run")
                and (id(row) in self.verified_fixes
                     or self.qualifies_fix(row, [prior for m, prior in self.verified if m <= n],
                                           enclosing=enclosing, optional=optional))
            )
        return self.qualification[key]

    def preserved(self, start, end, *, fix_ranges=()):
        key = start, end, fix_ranges
        if key not in self.preserved_spans:
            self.preserved_spans[key] = _commits_preserved(
                self.core, self.repo_dir, start, end, self.merge_checks, self.reviewed_merges,
                fix_ranges=fix_ranges, merge_details=self.merge_details,
                path_cache=self.path_cache, edge_drops=self.edge_drops,
            )
        return self.preserved_spans[key]

    def resolutions(self, base, start, end, before):
        if not self.fixes.get(base):
            return set()
        key = base, start, end
        if key not in self.contained:
            self.contained[key] = self._contained_resolutions(*key)
        return {run for run, n in self.contained[key].items() if before is None or n < before}

    def _contained_resolutions(self, base, start, end):
        resolved = {}
        fixes = self.fixes[base]
        commits = self._commits(start, end)
        for last in commits.intersection(fixes):
            for n, fix in fixes[last]:
                first = fix["delta_from"]
                if first != start and first not in commits:
                    continue
                targets = tuple(self._contained_targets(fix, n, base, commits, end))
                if not targets:
                    continue
                reviewed = self._commits(first, last)
                if (last not in reviewed or not self.qualifies(n, fix)
                        or not self.preserved(last, end, fix_ranges=((first, last),))):
                    continue
                for run, head in targets:
                    if head == first or head in reviewed:
                        resolved[run] = min(resolved.get(run, n), n)
        return resolved

    def _contained_targets(self, fix, n, base, commits, end):
        for run in fix["resolves"]:
            target_n, target_base, head = self.targets.get(run, (n, None, None))
            if target_n < n and target_base == base and head != end and head in commits:
                yield run, head


def _contained_fix_qualifier(core, catalog, author_for, allow_same_family, author_runs=(), *, required=True):
    def qualifies(row, reviewed, *, enclosing=None, verified_fixes=(), optional=False):
        if core._runs.key(row.get("run_id")) in author_runs or row.get("role") == "implementer":
            return False
        examined = row.get("base"), row.get("head")
        if not all(isinstance(sha, str) and sha for sha in examined):
            return False
        author = author_for(*examined)
        # A contained review may have no scope of its own. Use the enclosing
        # implementation receipt only for findings in that verified range.
        if not author and enclosing and examined != enclosing:
            author = author_for(*enclosing)
        if (enclosing or optional) and not required and not author:
            # As in _landing_receipt, an unscoped optional review needs no identity receipt.
            return True
        if row.get("role") != "reviewer":
            return False
        models = catalog()
        family = core._receipt_family(models, author)
        if not family or author.get("role") not in ("implementer", "orchestrator"):
            return False
        return core._qualifying_review(
            reviewed, (row,), models, author, family, verified_transitions=True,
            verified_fixes=verified_fixes,
            same_family_range=examined if allow_same_family is None or allow_same_family(family) else None,
        )

    return qualifies


def _delta_coverage(core, repo_dir, rows, earlier, base, start, end):
    ranges, history = _review_delta_history(earlier, base, start)
    ranges.update(_intermediate_delta_ranges(core, repo_dir, rows, base, start, end))
    for row in history:
        if delta := row.get("delta_from"):
            ranges.update(_intermediate_delta_ranges(core, repo_dir, rows, row["base"], delta, row["head"]))
    return ranges, history


def _delta_review_requirements(core, rows, n, row, options, rebase_errors, *, repo_dir=None, historical=False,
                               evidence=None):
    """Return outstanding findings and resolutions borrowed from contained deltas."""
    evidence = evidence or _DeltaEvidence(core, repo_dir, rows, options, rebase_errors)
    base, delta = row["base"], row["delta_from"]
    earlier = {id(prior): i for i, prior in evidence.verified if n is None or i < n}
    ranges, history = _review_delta_history([prior for i, prior in evidence.verified if n is None or i < n],
                                           base, delta)
    spans = [(n, base, delta, row["head"])]
    spans.extend((earlier[id(prior)], prior["base"], prior["delta_from"], prior["head"])
                 for prior in history if prior.get("delta_from"))
    resolved = {run for prior in history if prior.get("resolves")
                and core._review_outcome(prior, earlier[id(prior)], options) in ("clean", "nonblocking")
                and (evidence.qualifies_fix is None
                     or evidence.qualifies(earlier[id(prior)], prior, optional=True))
                for run in prior["resolves"]}
    nested = set()
    for before, span_base, start, end in spans:
        ranges.update(evidence.intermediate_ranges(span_base, start, end, before=n if historical else None,
                                                   verified=historical))
        nested.update(evidence.resolutions(span_base, start, end, before))
    if not historical:
        for i, prior in rows:
            if (prior.get("base"), prior.get("head")) in ranges:
                core._review_ranges._invalid_range_diff_findings(core, i, prior, rebase_errors)
    resolved.update(nested)
    required = {prior["run_id"] for i, prior in rows
                if (not historical or i < n) and (prior.get("base"), prior.get("head")) in ranges
                and prior.get("dirty") is False and prior.get("run_id")
                and core._review_outcome(prior, i, options) not in ("clean", "nonblocking")
                and core._runs.key(prior["run_id"]) not in resolved}
    return required, nested


def _pending_delta_findings(core, repo_dir, rows, source, options, rebase_errors, *, end=None):
    base, head = source
    delta = {"base": base, "head": end or head, "delta_from": head}
    required, _ = _delta_review_requirements(core, rows, None, delta, options, rebase_errors, repo_dir=repo_dir)
    return sorted(required)


def _linear_delta(core, repo_dir, start, end):
    rc, parents = core._git(repo_dir, "--no-replace-objects", "rev-list", "--first-parent", "--parents",
                            f"{start}..{end}")
    commits = [line.split() for line in parents.splitlines()]
    return (rc == 0 and bool(commits) and commits[-1][-1] == start
            and all(len(commit) == 2 for commit in commits))


def _has_full_coverage(rows, base, head, *, errors=(), verified_range_diffs=False):
    covered = set()
    for n, row in rows:
        if n in errors or row.get("dirty") is not False or row.get("_implementer_run") or row.get("role") == "implementer":
            continue
        examined = row.get("base"), row.get("head")
        if not examined[0] or not examined[1] or examined[0] == examined[1]:
            continue
        if any(key in row for key in ("scope", "old_base", "old_head")):
            if (row.get("old_base"), row.get("old_head")) in covered or (
                verified_range_diffs and covered and row.get("scope") in ("range-diff", "merge-resolution")
            ):
                covered.add(examined)
        elif delta := row.get("delta_from"):
            if (examined[0], delta) in covered:
                covered.add(examined)
        else:
            covered.add(examined)
    return (base, head) in covered


def _has_delta_predecessor(rows, n, row, errors):
    earlier = [(m, prior) for m, prior in rows if m < n]
    return _has_full_coverage(earlier, row["base"], row["delta_from"], errors=errors, verified_range_diffs=True)


def _landing_delta_reviews(core, rows, matching, options, rebase_errors, *, record_delta=None, repo_dir=None,
                           evidence=None):
    evidence = evidence or _DeltaEvidence(core, repo_dir, rows, options, rebase_errors)
    eligible, pending = [], None
    for n, row in matching:
        delta = row.get("delta_from")
        if not delta or core._review_outcome(row, n, options) not in ("clean", "nonblocking"):
            eligible.append((n, row))
            continue
        if row.get("scope") != "range-diff" and not _has_delta_predecessor(rows, n, row, rebase_errors):
            pending = n, row, None
            continue
        # Include findings from concurrent reviews recorded after this delta.
        required, _ = _delta_review_requirements(core, rows, n, row, options, rebase_errors, evidence=evidence)
        if required.difference(row.get("resolves", ())):
            pending = n, row, required
        else:
            eligible.append((n, row))
    if pending and _needs_pending_delta(evidence, eligible, pending):
        n_pending, row, runs = pending
        if record_delta is not None:
            raise ValueError(record_delta(n_pending, row, None if runs is None else sorted(runs)))
        if runs is None:
            raise ValueError(f"restore the review of {row['delta_from']} or record a full review of "
                             f"{row['base']}..{row['head']}")
        flags = " ".join(f"--resolves {core.shlex.quote(run)}" for run in sorted(runs))
        raise ValueError(f"re-review from --delta-from {row['delta_from']} and record a qualifying independent review with {flags}")
    return core._unresolved_reviews(eligible)


def _needs_pending_delta(evidence, eligible, pending):
    if not eligible:
        return True
    n, row, runs = pending
    if runs and all(evidence.core._runs.key(prior.get("run_id")) in runs for _, prior in eligible):
        if _delta_diff_status(evidence.core, evidence.repo_dir, row["delta_from"], row["head"]) == 0:
            return True
        verified = [prior for _, prior in evidence.verified]
        return any(
            _delta_resolution_issue(evidence.core, evidence.repo_dir, row, prior, verified, evidence.options)
            for _, prior in eligible
        )
    # Keep the fix command for a qualifying wider review when a same-head fix cannot qualify.
    return (evidence.qualifies_fix is not None
            and all(prior.get("delta_from") and prior.get("resolves") and not evidence.qualifies(m, prior)
                    for m, prior in eligible)
            and evidence.qualifies(n, row))
