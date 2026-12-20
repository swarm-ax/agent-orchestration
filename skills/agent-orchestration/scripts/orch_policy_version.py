"""Version parsing for repository policy requirements."""

import json
from pathlib import Path
import re
import shlex


_COMPONENT = r"(0|[1-9][0-9]*)"
_VERSION = re.compile(r"\.".join([_COMPONENT] * 3))


class SkillVersionHold(Exception):
    """A target policy cannot be enforced by this installation."""


def minimum_version(value):
    """Return a numeric minimum, or None for a malformed policy value."""
    return installed_version(value[2:]) if isinstance(value, str) and value.startswith(">=") else None


def installed_version(value):
    """Compare canonical components by digit count, then lexicographically."""
    match = _VERSION.fullmatch(value) if isinstance(value, str) else None
    if not match:
        return None
    return tuple((len(part), part) for part in match.groups())



_NESTED_OPTIONS = {
    ("Board", "state_prefixes"): {"needs-owner", "in-progress", "pending", "done", "blocked"},
    ("Priority", "thresholds"): {"P0", "P1", "P2"},
    ("Supervision", "child_health"): {"window_hours", "cap_closures", "repeat_friction", "escalations"},
}
_HARNESS_OPTIONS = {"cross_family_high_risk"}


def project_options(field, option, value, unknown):
    def project(mapping, known, prefix):
        if unknown is not None:
            unknown.update((*prefix, key) for key in mapping.keys() - known)
        return {key: item for key, item in mapping.items() if key in known}

    if not isinstance(value, dict):
        return value
    if known := _NESTED_OPTIONS.get((field, option)):
        return project(value, known, (option,))
    if (field, option) == ("Review-options", "by_harness"):
        result = {}
        for name, options in value.items():
            if not isinstance(options, dict):
                result[name] = options
                continue
            result_for_harness = project(options, _HARNESS_OPTIONS, (option, name))
            if result_for_harness or not options:
                result[name] = result_for_harness
        return result
    return value


def update_instruction(repo_dir):
    skill_dir = Path(__file__).resolve().parents[1]
    repo = Path(repo_dir).resolve()
    global_lock = Path.home() / ".agents/.skill-lock.json"
    project_lock = repo / "skills-lock.json"
    candidates = ((global_lock, "-g"), (project_lock, "-p"))
    if (repo / ".agents/skills/agent-orchestration").resolve() == skill_dir:
        candidates = candidates[::-1]
    for lock, flag in candidates:
        try:
            data = json.loads(lock.read_text(encoding="utf-8"))
        except (OSError, ValueError, RecursionError):
            continue
        skills = data.get("skills") if isinstance(data, dict) else None
        if isinstance(skills, dict) and isinstance(skills.get("agent-orchestration"), dict):
            command = f"npx skills update agent-orchestration {flag}"
            if flag == "-p":
                command = f"cd {shlex.quote(str(repo))} && {command}"
            return f"run {command}"
    return "update agent-orchestration using the original installation method"


def repair_minimum(source, fields):
    return (f"edit {source}: replace the Skill-version declaration with one "
            "'- Skill-version: >=X.Y.Z' line using the required release numbers"
            if "Skill-version" in fields else
            f"edit {source}: keep one '- Skill-version: >=X.Y.Z' line using the required release numbers")


def diagnostics(core, repo_dir, loaded):
    unknown = loaded.get("unknown_keys", ())
    minimum = minimum_version(loaded["parsed"].get("Skill-version"))
    installed = core._ledger.installed_skill_version() if minimum is not None else None
    current = installed_version(installed)
    outdated = minimum is not None and (current is None or current < minimum)
    update = update_instruction(repo_dir) if unknown or outdated else ""
    warnings = tuple(
        f"{loaded['source_rel']}: unknown policy key {'.'.join(path)!r} ignored; {update}"
        for path in unknown
    )
    hold = None
    if "Skill-version" in loaded["invalid_fields"]:
        hold = repair_minimum(loaded["source_rel"], loaded["fields"])
    elif outdated:
        required = loaded["parsed"]["Skill-version"]
        hold = f"{loaded['source_rel']} requires Skill-version: {required} (installed: {installed}); {update}"
    return warnings, hold
