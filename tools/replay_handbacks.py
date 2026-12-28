#!/usr/bin/env python3
"""Replay saved handbacks against a fresh GitHub PR snapshot without reading threads."""

import argparse
from base64 import b64encode
from collections import Counter
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile

PR = re.compile(r"^PR (https://github\.com/([\w.-]+/[\w.-]+)/pull/([1-9][0-9]*)), head ([a-f0-9]{7,64})\b", re.M | re.I)
STATUS = re.compile(r"^STATUS: (DONE|BLOCKED|INCOMPLETE|ESCALATE)\b")
DECLARED_STATUS = re.compile(r"STATUS: (DONE|BLOCKED|INCOMPLETE|ESCALATE)(?:\s+.*)?")
REPORT_LIMIT = 16 * 1024 * 1024


def saved_reports(folder, repo):
    seen = set()
    files = {*folder.glob("*-report*.md"), *folder.glob("*-review-r*.md")}
    for path in sorted(files, key=lambda p: (p.stat().st_mtime_ns, p.name), reverse=True):
        text = path.read_text(encoding="utf-8", errors="replace").lstrip("\ufeff\n")
        matches = [match for match in PR.finditer(text) if match[2].lower() == repo.lower()]
        if matches and matches[-1][3] not in seen:
            seen.add(matches[-1][3])
            yield text, matches[-1]


def read_forge(repo, number):
    result = subprocess.run(
        ["gh", "pr", "view", number, "--repo", repo, "--json", "headRefOid,state"],
        capture_output=True, text=True, timeout=20,
    )
    if result.returncode == 0:
        return json.loads(result.stdout)
    return None


def receipt_for_report(text, match, snapshot):
    sha = match[4].lower()
    if len(sha) not in (40, 64):
        current = snapshot["headRefOid"]
        if not current.startswith(sha):
            return None
        sha = current
    status = STATUS.match(text)
    return {"STATUS": status[1] if status else "DONE", "HEAD": sha, "PR": match[1],
            "CHECKS": "", "OBSTACLES": [], "VERIFICATION": [], "SUMMARY": ""}


def replay_handbacks(repo, folder, engine):
    counts = Counter()
    maximum = 0
    pinned_node = engine / "node_modules/.bin/node"
    command = [pinned_node if pinned_node.is_file() else "node", engine / "src/cli.ts"]
    with tempfile.TemporaryDirectory(prefix="replay-handbacks-") as temp:
        root = Path(temp)
        forge = root / "gh"
        forge.write_text('#!/bin/sh\ntest "$3" = "$REPLAY_PR" || exit 1\nprintf "%s\\n" "$REPLAY_HEAD"\n')
        forge.chmod(0o700)
        env = {**os.environ, "HOME": temp, "PATH": temp + os.pathsep + os.environ["PATH"],
               "AO_INTERNAL_STREAM": "receipt"}
        env.pop("NODE_OPTIONS", None)
        for text, match in saved_reports(folder, repo):
            number = match[3]
            snapshot = read_forge(repo, number)
            if snapshot is None:
                counts["forge-unavailable"] += 1
                continue
            first_line = next((line.strip() for line in text.splitlines() if line.strip()), "")
            receipt = receipt_for_report(text, match, snapshot)
            if receipt is None:
                counts["unresolved-short-sha"] += 1
                continue
            report = (text + "\n\n```orch-receipt\n" + json.dumps(receipt) + "\n```\n").encode("utf-8")
            if len(report) > REPORT_LIMIT:
                counts["unverified"] += 1
                continue
            declared = DECLARED_STATUS.fullmatch(first_line)
            request = {
                "mode": "intake", "raw": b64encode(report).decode("ascii"),
                "directory": str(root / "receipts"), "checkout": temp,
                "declared": declared[1] if declared else None,
                "expectedRepo": f"github.com/{repo.lower()}", "expectedPr": number,
                "expectPr": False, "designBlock": False,
            }
            with tempfile.TemporaryFile() as stream:
                stream.write(json.dumps(request).encode("ascii"))
                stream.seek(0)
                result = subprocess.run(
                    command, stdin=stream,
                    cwd=root, env={**env, "REPLAY_PR": number, "REPLAY_HEAD": json.dumps(snapshot)},
                    capture_output=True, timeout=30,
                )
            try:
                response = json.loads(result.stdout)
                check = response["check"]
                summary_bytes = len(response["summary"].encode("utf-8")) + 1
            except (AttributeError, KeyError, TypeError, ValueError):
                check = "unverified"
                summary_bytes = 0
            maximum = max(maximum, summary_bytes + len(result.stderr))
            expected = ("head-mismatch" if receipt["HEAD"] != snapshot["headRefOid"] else
                        "closed-pr" if receipt["STATUS"] == "DONE" and snapshot["state"] != "OPEN" else "forge")
            counts[check if check == expected and result.returncode == 0 else "unverified"] += 1
    decided = sum(counts[key] for key in ("forge", "head-mismatch", "closed-pr"))
    return dict(counts), decided, sum(counts.values()), maximum


def main():
    root = Path(__file__).resolve().parents[1]
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("reports", type=Path)
    parser.add_argument("--repo", required=True, help="GitHub OWNER/REPO for the sample")
    args = parser.parse_args()
    counts, decided, total, maximum = replay_handbacks(args.repo, args.reports, root / "engine")
    print(json.dumps({"outcomes": counts, "decided_without_thread_read": decided,
                      "total": total, "max_output_bytes": maximum}, sort_keys=True))
    return 0 if total and decided / total >= 0.9 else 1


if __name__ == "__main__":
    sys.exit(main())
