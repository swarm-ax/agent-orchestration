"""Produce and verify short-lived GitHub Actions validation markers."""

import argparse
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

WORKFLOWS = {
    "validate": ("Repository rules check", (
        "Check repo rules (PRs also require a fragment for guarded changes)",
    )),
    "typescript": ("typescript", ("Check vendored CI recovery", "Ratchet Oxlint configuration",
                                  "Check runtime pin", "Run fast gates", "Check production dependencies",
                                  "Run pnpm test")),
    "native-engine": ("Native engine (ubuntu-22.04)", ("Build and smoke native executable",
                                                      "Cross-build and verify the other four POSIX targets")),
}
PRODUCER = "tools/validation_key.py"
UPLOAD = "Upload validation marker"
SHA = re.compile(r"[0-9a-f]{40}")
AGE = timedelta(hours=2)


def workflow_path(workflow):
    return f".github/workflows/{workflow}.yml"


def validation_command(*args, timeout=5):
    return subprocess.check_output(args, timeout=timeout).strip()


def validation_git(*args):
    return validation_command("git", *args).decode()


def validation_key(head_tree, base_tree, runner, runtime, workflow, producer):
    fields = [head_tree, base_tree, *runner, *runtime, sha256(workflow).hexdigest(), sha256(producer).hexdigest()]
    return sha256(json.dumps(["validation-key-v1", *fields], separators=(",", ":")).encode()).hexdigest()


def compute(workflow, base, env):
    head = env["GITHUB_SHA"]
    if not SHA.fullmatch(head) or not SHA.fullmatch(base) or validation_git("rev-parse", "HEAD") != head:
        raise ValueError("unverified checkout or base")
    if env["GITHUB_EVENT_NAME"] == "pull_request" and validation_git("rev-parse", "HEAD^1") != base:
        raise ValueError("PR merge commit has a different base")
    paths = (workflow_path(workflow), PRODUCER)
    if validation_git("diff", "--name-only", "--no-renames", base, head, "--", *paths):
        raise ValueError("validation workflow or producer changed")
    runner = [env[name] for name in ("RUNNER_OS", "RUNNER_ARCH", "ImageOS", "ImageVersion")]
    if not all(runner) or runner[0] != "Linux":
        raise ValueError("unknown runner image")
    runtime = [sys.version]
    if workflow == "validate":
        runtime.append(validation_command("node", "--version").decode())
    else:
        runtime.extend([Path(".nvmrc").read_text().strip(),
                        json.loads(Path("engine/package.json").read_text())["devEngines"]["packageManager"]["version"]])
    if not all(runtime):
        raise ValueError("unknown runtime")
    head_tree = validation_git("rev-parse", "HEAD^{tree}")
    base_tree = validation_git("rev-parse", f"{base}^{{tree}}")
    return validation_key(head_tree, base_tree, runner, runtime, *(Path(path).read_bytes() for path in paths))


def producer_unchanged(comparison, paths, base):
    files = comparison["files"]
    if (comparison["status"] not in ("ahead", "identical") or type(comparison["behind_by"]) is not int
            or comparison["behind_by"] != 0 or comparison["merge_base_commit"]["sha"] != base
            or not isinstance(files, list) or len(files) >= 300):
        return False
    return all(isinstance(file["filename"], str) and file["filename"] not in paths
               and file.get("previous_filename") not in paths for file in files)


def positive_id(value):
    return type(value) is int and value > 0


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def verified_run(api, repo_id, workflow, event, head, base, marker, artifact, now):
    link = artifact.get("workflow_run") or {}
    run_id = link.get("id")
    sha = link.get("head_sha", "")
    if (artifact["name"] != marker or artifact["expired"] is not False or not positive_id(run_id)
            or link.get("repository_id") != repo_id or link.get("head_repository_id") != repo_id
            or not SHA.fullmatch(sha)):
        return False
    created = timestamp(artifact["created_at"])
    if not timedelta(0) <= now - created <= AGE:
        return False

    run = api(f"actions/runs/{run_id}")
    if (run["id"] != run_id or run["event"] != event or run["status"] != "completed"
            or run["conclusion"] != "success" or run["path"] != workflow_path(workflow)
            or run["head_sha"] != sha or run["repository"]["id"] != repo_id
            or run["head_repository"]["id"] != repo_id or type(run["run_attempt"]) is not int
            or run["run_attempt"] != 1):
        return False
    if event == "merge_group" and (sha != head or not run["head_branch"].startswith("gh-readonly-queue/main/")):
        return False
    if event == "pull_request" and not producer_unchanged(
        api(f"compare/{base}...{sha}"), (workflow_path(workflow), PRODUCER), base,
    ):
        return False

    response = api(f"actions/runs/{run_id}/attempts/1/jobs?per_page=100")
    jobs = response["jobs"]
    if response["total_count"] != len(jobs):
        return False
    job_name, steps = WORKFLOWS[workflow]
    required = {job_name: (*steps, UPLOAD)}
    if workflow == "validate":
        metadata = [job for job in jobs if job["name"] == "edited-metadata"]
        if len(metadata) != 1 or metadata[0]["conclusion"] != "skipped":
            return False
        required.update({"validate": (), "Select unit shards": (), "Gate fuzz": ()})
    elif workflow == "typescript" and event == "pull_request":
        required[job_name] += ("Check added comments",)

    for name, required_steps in required.items():
        matches = [job for job in jobs if job["name"] == name]
        if len(matches) != 1:
            return False
        job = matches[0]
        if job["status"] != "completed" or job["conclusion"] != "success" or job["head_sha"] != sha:
            return False
        for step_name in required_steps:
            matches = [step for step in job["steps"] if step["name"] == step_name]
            if len(matches) != 1 or matches[0]["status"] != "completed" or matches[0]["conclusion"] != "success":
                return False
            if step_name == UPLOAD and not (
                timestamp(matches[0]["started_at"]) - timedelta(seconds=5)
                <= created <= timestamp(matches[0]["completed_at"]) + timedelta(seconds=60)
            ):
                return False
    return True


def github_api(repo):
    if not re.fullmatch(r"[\w.-]+/[\w.-]+", repo):
        raise ValueError("invalid GitHub repository")
    deadline = time.monotonic() + 12

    def request(path):
        remaining = deadline - time.monotonic()
        if remaining <= 0:
            raise TimeoutError("validation probe deadline")
        return json.loads(validation_command("gh", "api", f"repos/{repo}/{path}", timeout=min(4, remaining)))

    return request


def probe_validation(api, repo_id, workflow, event, head, base, key, now):
    source = {"merge_group": "pull_request", "push": "merge_group"}[event]
    marker = f"validation-key-{key}"
    artifacts = api(f"actions/artifacts?name={marker}&per_page=20")["artifacts"]
    for artifact in artifacts:
        if verified_run(api, repo_id, workflow, source, head, base, marker, artifact, now):
            return True
    return False


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("mode", choices=("compute", "probe"))
    parser.add_argument("workflow", choices=WORKFLOWS)
    args = parser.parse_args()
    env = os.environ
    try:
        event, base, head = (env[name] for name in ("GITHUB_EVENT_NAME", "BASE_SHA", "GITHUB_SHA"))
        repo_id = int(env["GITHUB_REPOSITORY_ID"])
        if not positive_id(repo_id):
            raise ValueError("invalid repository ID")
        key = compute(args.workflow, base, env)
        if args.mode == "probe":
            if not probe_validation(
                github_api(env["GITHUB_REPOSITORY"]), repo_id, args.workflow, event, head, base, key,
                datetime.now(timezone.utc),
            ):
                return
            output = "verified=true\n"
        else:
            if event not in ("pull_request", "merge_group") or env["GITHUB_RUN_ATTEMPT"] != "1":
                return
            if event == "pull_request":
                pr = json.loads(Path(env["GITHUB_EVENT_PATH"]).read_bytes())
                if pr["action"] == "edited" or pr["pull_request"]["head"]["repo"]["id"] != repo_id:
                    return
            marker = f"validation-key-{key}"
            Path(env["RUNNER_TEMP"], "validation-key.txt").write_text(marker + "\n")
            output = f"marker={marker}\n"
        with Path(env["GITHUB_OUTPUT"]).open("a") as out:
            out.write(output)
    except (KeyError, TypeError, AttributeError, ValueError, OSError, subprocess.SubprocessError):
        print("Validation marker unavailable.")


if __name__ == "__main__":
    main()
