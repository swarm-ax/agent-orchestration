"""The repository policy fields the repository checks read, without the skill's scripts.

`load_repo_policy` answers like `orch._load_repo_policy(root, check_fs=False)` for `found`, `source_rel`,
`parsed["Skill-version"]`, `parsed["Review-options"]` and `"Skill-version" in invalid_fields`; every other field is
left out. tests/test_repo_policy.py holds it to the script's answers while both exist.
"""

import json
import os
import re
import stat

from .repo_terms import minimum_version

POLICY_KEYS = (
    "Skill-version", "Implement", "Review", "PR", "Land", "Merge-queue", "Merge-queue-checks", "Merged-result check",
    "Merged-result env", "High risk", "Models", "Conversations", "Surface", "Evidence", "Verification", "Checkpoints",
    "Known failures", "Retro land", "Retro lanes", "Repo-name", "Ledger", "Usage", "Context", "Tick", "Board",
    "Supervision", "Release", "Review-options", "Refusal", "Review-skip", "Rebalance", "Worker-self-review",
    "Publish-mode", "Review-signal", "Review-attest", "Prod", "Prod-remote", "Prod-changes", "Prod-window-override",
    "Owner-language", "Report-acks", "Retro", "Worktrees", "Priority",
)
_KEY_MAP = {key.lower(): key for key in POLICY_KEYS}
_GATE_NAME = r"(?<![a-z0-9])review[\s_*`-]*(signal|attest|options)(?![a-z0-9])"
_GATE_DECLARATION = re.compile(r"^\s*(?:\|\s*)?[*_`]*" + _GATE_NAME + r"[*_`]*\s*[:|]", re.I)
_RETRO_DECLARATION = re.compile(r"^\s*[*_`]*Retro lanes[*_`]*\s*:", re.I)
_RETRO_SETTINGS = re.compile(r"^\s*\ufeff?\s*(?:[-*+|]\s*)?[*_`]*Retro[*_`]*\s*[:|]", re.I)
_LINK = re.compile(r"!?\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+\"[^\"]*\")?\s*\)")
_FENCE = r"^\s{0,3}(`{3,}|~{3,})"


def _read_policy_file(path):
    """`(lines, unreadable)`: lines is None for a file that does not exist or cannot be read."""
    try:
        mode = os.stat(path).st_mode
    except FileNotFoundError:
        return None, os.path.lexists(path)
    except OSError:
        return None, True
    if not stat.S_ISREG(mode) or not mode & 0o444:
        return None, True
    try:
        with open(path, encoding="utf-8-sig", errors="replace") as fh:
            return fh.read().splitlines(), False
    except (OSError, UnicodeError):
        return None, True


def _agents_orchestration(lines):
    """The lines of the `## Orchestration` section of AGENTS.md, or None when it has none."""
    fence, in_section, section = None, False, []
    for line in lines:
        if fence:
            closing = re.match(r"^\s{0,3}(`{3,}|~{3,})\s*$", line)
            if closing and closing.group(1)[0] == fence[0] and len(closing.group(1)) >= len(fence):
                fence = None
            if in_section:
                section.append(line)
            continue
        opening = re.match(_FENCE, line)
        if opening:
            fence = opening.group(1)
            if in_section:
                section.append(line)
            continue
        if in_section and re.match(r"^#{1,2}\s+", line):
            break
        if not in_section and re.match(r"^##\s+Orchestration(?:\s+#*)?\s*$", line, re.I):
            in_section = True
            continue
        if in_section:
            section.append(line)
    return section if in_section else None


def _locate(root):
    """`(source_rel, lines)`, or None when the repository has no policy; an unreadable file has no lines."""
    lines, unreadable = _read_policy_file(os.path.join(root, ".agents", "orchestration.md"))
    if unreadable or lines is not None:
        return ".agents/orchestration.md", lines or []
    lines, unreadable = _read_policy_file(os.path.join(root, "AGENTS.md"))
    if unreadable:
        return "AGENTS.md", []
    section = _agents_orchestration(lines) if lines is not None else None
    return None if section is None else ("AGENTS.md", section)


def _text_lines(lines):
    fence = None
    for line in lines:
        if fence:
            closing = re.match(r"^\s{0,3}(`{3,}|~{3,})\s*$", line)
            if closing and closing[1][0] == fence[0] and len(closing[1]) >= len(fence):
                fence = None
            continue
        opening = re.match(_FENCE, line)
        if opening:
            fence = opening[1]
            yield ""
        else:
            yield line


def _strip_key_markup(raw):
    key = raw.strip()
    for wrap in ("**", "__", "`"):
        if len(key) > 2 * len(wrap) and key.startswith(wrap) and key.endswith(wrap):
            key = key[len(wrap):-len(wrap)].strip()
    return key


def _parse_fields(lines):
    """`(fields, invalid)`; `invalid` holds the keys declared twice or without a value."""
    fields, invalid, last_key = {}, set(), None
    for line in _text_lines(lines):
        if re.match(r"^[ \t]+[-*+]\s+", line):
            last_key = None
        elif re.match(r"^[ \t]+\S", line):
            if last_key is None or _GATE_DECLARATION.match(line) or _RETRO_DECLARATION.match(line) or _RETRO_SETTINGS.match(line):
                last_key = None
            else:
                fields[last_key] += " " + line.strip()
        elif re.match(r"^[-*]\s+", line):
            last_key = None
            match = re.match(r"^[-*]\s+([^:\n]+?):\s*(.*)$", line)
            key = _KEY_MAP.get(_strip_key_markup(match.group(1)).lower()) if match else None
            if not key:
                continue
            if key in fields or not match.group(2).strip():
                invalid.add(key)
                continue
            fields[key] = match.group(2).strip()
            last_key = key
        else:
            last_key = None
    return fields, invalid


def _split_items(text):
    """Split `;`-separated items outside `(...)`, `[...]` and backticks."""
    items, buf = [], []
    paren = bracket = 0
    in_tick = False
    for c in text:
        if in_tick:
            in_tick = c != "`"
        elif c == "`":
            in_tick = True
        elif c == "(":
            paren += 1
        elif c == ")" and paren > 0:
            paren -= 1
        elif c == "[":
            bracket += 1
        elif c == "]" and bracket > 0:
            bracket -= 1
        elif c == ";" and paren == 0 and bracket == 0:
            if item := "".join(buf).strip():
                items.append(item)
            buf = []
            continue
        buf.append(c)
    if tail := "".join(buf).strip():
        items.append(tail)
    return items


def _negated_glob_class(glob):
    i = 0
    while i < len(glob):
        if glob[i] == "[" and (end := glob.find("]", i + 1)) > i + 1:
            if glob[i + 1] in "!^":
                return glob[i:end + 1]
            if "/" not in glob[i + 1:end]:
                i = end
        i += 1
    return None


def _path_glob_error(glob):
    if _negated_glob_class(glob):
        return True
    normalized = glob.removeprefix("./")
    return not normalized or glob.startswith("!") or "//" in glob or "." in normalized.split("/")


def _plain_glob(glob):
    """True when the `High risk` grammar reads `glob` as exactly one glob and reports no error."""
    return (_split_items(glob) == [glob]
            and not (glob.startswith(("/", "~")) or any(c in glob for c in "{},:") or any(c.isspace() for c in glob)
                     or _LINK.search(glob) or ".." in glob.split("/") or "***" in glob
                     or glob.count("[") != glob.count("]") or "[]" in glob))


def _glob_re(glob):
    if glob.endswith("/"):
        glob += "**"
    elif not re.search(r"[*?[]", glob):
        return re.compile(re.escape(glob) + r"(?:/.*)?\Z")
    out, i = [], 0
    while i < len(glob):
        if glob.startswith("**/", i):
            out.append("(?:.*/)?")
            i += 3
        elif glob.startswith("**", i):
            out.append(".*")
            i += 2
        elif glob[i] == "[":
            end = glob.find("]", i + 1)
            if end > i + 1 and "/" not in glob[i + 1:end]:
                inner = glob[i + 1:end]
                out.append("[" + ("^" + inner[1:] if inner.startswith("!") else inner) + "]")
                i = end + 1
            else:
                out.append(re.escape("["))
                i += 1
        else:
            out.append("[^/]*" if glob[i] == "*" else "[^/]" if glob[i] == "?" else re.escape(glob[i]))
            i += 1
    return re.compile("".join(out) + r"\Z")


def _exclusion(glob):
    if (not isinstance(glob, str) or glob.startswith("./") or "\\" in glob or not glob.isprintable()
            or _path_glob_error(glob) or not _plain_glob(glob)):
        return False
    try:
        _glob_re(glob)
    except re.error:
        return False
    return True


def _int(value):
    return isinstance(value, int) and not isinstance(value, bool)


def _positive(value):
    return _int(value) and 0 < value <= 2**31 - 1


def _text_path(value):
    return (isinstance(value, str)
            and all(re.fullmatch(r"[\w.-]+", part) and part not in (".", "..") for part in value.rstrip("/").split("/")))


def _cross_family(value):
    return isinstance(value, bool) or value == "strict"


def _harness_scopes(value):
    return isinstance(value, dict) and all(
        isinstance(name, str) and re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._-]*", name)
        and isinstance(options, dict) and set(options) == {"cross_family_high_risk"}
        and _cross_family(options["cross_family_high_risk"])
        for name, options in value.items())


def _classes(value, allowed):
    return isinstance(value, list) and all(isinstance(kind, str) and kind in allowed for kind in value) and len(set(value)) == len(value)


def _nonblocking(value):
    return (isinstance(value, list) and all(kind in ("follow-up", "accepted-risk") for kind in value)
            and "follow-up" in value and len(set(value)) == len(value))


def _bool(value):
    return isinstance(value, bool)


_REVIEW_OPTIONS = {
    "max_rounds": _positive, "stop_on_regression": _bool,
    "post_cap_fix_review": lambda value: isinstance(value, str) and value in ("never", "once"),
    "round_counting": lambda value: value in ("patch", "review"),
    "on_cap": lambda value: value in ("final-review", "close-and-redesign", "ask"),
    "block_followups_before_cap": _bool, "reviewer_runs_ci_suites": _bool,
    "followup_target": lambda value: isinstance(value, str) and bool(value.strip()) and not any(ord(c) < 32 for c in value),
    "chain_automatic_merges": _bool, "changelog_fragment_dir": _text_path,
    "auto_activating_exclude": lambda value: isinstance(value, list) and all(map(_exclusion, value)),
    "hygiene_paths": lambda value: isinstance(value, list) and all(map(_exclusion, value)),
    "text_only_paths": lambda value: isinstance(value, list) and all(map(_text_path, value)),
    "after_cap_blocking": lambda value: _classes(value, ("regression-vs-base", "security", "data-loss")),
    "after_cap_nonblocking": _nonblocking,
    "max_self_passes": lambda value: _int(value) and value >= 0,
    "cross_family_high_risk": _cross_family, "allow_authorized_exception": _bool, "by_harness": _harness_scopes,
}


def _by_harness(value):
    """Drop the options of a harness scope that this reader does not know."""
    if not isinstance(value, dict):
        return value
    result = {}
    for name, options in value.items():
        if not isinstance(options, dict):
            result[name] = options
            continue
        known = {key: item for key, item in options.items() if key == "cross_family_high_risk"}
        if known or not options:
            result[name] = known
    return result


def _review_options(raw):
    try:
        values = json.loads(raw)
    except (ValueError, RecursionError):
        return None
    if not isinstance(values, dict):
        return None
    values = {key: _by_harness(item) if key == "by_harness" else item for key, item in values.items() if key in _REVIEW_OPTIONS}
    return None if any(not _REVIEW_OPTIONS[key](item) for key, item in values.items()) else values


def load_repo_policy(root):
    located = _locate(os.fspath(root))
    if located is None:
        return {"found": False, "parsed": {}, "invalid_fields": set()}
    source_rel, lines = located
    policy = {"found": True, "source_rel": source_rel, "parsed": {}}
    fields, policy["invalid_fields"] = _parse_fields(lines)
    if "Skill-version" in fields:
        if minimum_version(fields["Skill-version"]) is None:
            policy["invalid_fields"].add("Skill-version")
        else:
            policy["parsed"]["Skill-version"] = fields["Skill-version"]
    if "Review-options" in fields:
        policy["parsed"]["Review-options"] = _review_options(fields["Review-options"])
    return policy
