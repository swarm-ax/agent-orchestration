"""Optional release notes generated from replay reports."""

import json
import math
import os
import shlex
from pathlib import Path

from .repo_common import REPO_ROOT

DEFAULT_RELEASE_WAIT = 900


def replay_summary_section(path):
    """Format an optional replay report for release notes."""
    report = json.loads(Path(path).read_text(encoding="utf-8"))
    if not isinstance(report, dict) or report.get("status") not in ("ok", "diverged"):
        raise ValueError("invalid replay report")
    total = report.get("total_rows")
    diffs = report.get("total_diffs")
    resources = report.get("resources")
    if (type(total) is not int or total < 0 or type(diffs) is not int or diffs < 0
            or not isinstance(resources, dict)):
        raise ValueError("invalid replay report")
    lines = ["## Replay parity and performance delta", "",
             f"Status: {report['status']}; rows: {total}; differences: {diffs}.", "",
             "| Resource | Baseline | Candidate | Delta | Ratio |",
             "| --- | ---: | ---: | ---: | ---: |"]
    for name in ("calls", "bytes", "duration_ms"):
        value = resources.get(name)
        if not isinstance(value, dict) or any(key not in value for key in ("baseline", "candidate", "delta", "ratio")):
            raise ValueError("invalid replay report")
        numbers = [value[key] for key in ("baseline", "candidate", "delta", "ratio")]
        if any(type(n) not in (int, float) or not math.isfinite(n)
               for n in numbers[:3]) or (numbers[3] is not None and
               (type(numbers[3]) not in (int, float) or not math.isfinite(numbers[3]))):
            raise ValueError("invalid replay report")
        lines.append(f"| {name} | {numbers[0]} | {numbers[1]} | {numbers[2]} | {numbers[3] if numbers[3] is not None else 'n/a'} |")
    return "\n".join(lines) + "\n"


def replay_summary_steps(steps, path):
    if path is None:
        return steps
    section = replay_summary_section(path)
    return [step + ["--notes", section] if step[:3] == ["gh", "release", "create"] else step for step in steps]


def queue_resume_command(root, wait_seconds, replay_summary_path=None):
    args = ["python3", "tools/repo.py", "release", "--publish"]
    if wait_seconds != DEFAULT_RELEASE_WAIT:
        args.extend(("--wait-seconds", str(wait_seconds)))
    if replay_summary_path is not None:
        args.extend(("--replay-summary", os.path.abspath(replay_summary_path)))
    if os.path.abspath(root) != os.path.abspath(REPO_ROOT):
        args.extend(("--root", os.path.abspath(root)))
    return shlex.join(args)
