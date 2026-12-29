"""Produce and verify short-lived GitHub Actions validation markers."""

import argparse
from datetime import datetime, timedelta, timezone
from fnmatch import fnmatchcase
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import time

WORKFLOWS = {
    "validate": ("validate", (
        "Check repo rules (PRs also require a fragment for guarded changes)",
        "Select unit tests",
        "Fuzz changed gate rules",
    )),
    "typescript": ("typescript", ("Check vendored CI recovery", "Ratchet Oxlint configuration",
                                  "Check runtime pin", "Run fast gates", "Check production dependencies",
                                  "Run pnpm test")),
    "native-engine": ("Native engine (ubuntu-22.04)", ("Check native suite results",)),
    "native-engine-host": ("Native engine (ubuntu-22.04)", ("Check native suite results",)),
}
PRODUCER = "tools/validation_key.py"
UPLOAD = "Upload validation marker"
UPLOADS = {"native-engine-host": "Upload host validation marker"}
UPLOAD_STEPS = (UPLOAD, *UPLOADS.values())
PROOF_JOBS = {"native-engine-host": {"native-linux-must-answer": {"Answer must-answer rows natively": "success"}}}
SHA = re.compile(r"[0-9a-f]{40}")
AGE = timedelta(hours=2)
GATE_BASE = ("skills/agent-orchestration/", "tests/fixtures/gate-stories/")
GATE_INPUTS = (*GATE_BASE, "tools/", "tests/fixtures/")
SUITE_DIFF = 'if git diff --quiet --no-renames "$CANDIDATE_BASE" HEAD -- \\\n'
OX_CONFIG = "engine/.oxlintrc.json"
OX_PRESET = "./node_modules/@swarm-ax/swarmready/presets/node-cli.json"
QUEUE_SELECTION_STEPS = {
    "Probe reusable validation": "success",
    "Check out full suite source": "skipped",
    "Check whether the candidate changes suite paths": "success",
}
QUEUE_JOBS = {
    "typescript": ("ts-selection", "Run pnpm test"),
    "native-engine": ("native-selection", "Check native suite results"),
}


def workflow_path(workflow):
    return f".github/workflows/{'native-engine' if workflow == 'native-engine-host' else workflow}.yml"


def validation_command(*args, timeout=5):
    return subprocess.check_output(args, timeout=timeout).strip()


def validation_git(*args):
    return validation_command("git", "--no-replace-objects", *args).decode()


def validation_key(head_inputs, base_inputs, runner, runtime, workflow, producer):
    fields = [head_inputs, base_inputs, runner, runtime, sha256(workflow).hexdigest(), sha256(producer).hexdigest()]
    return sha256(json.dumps(["validation-key-v2", *fields], separators=(",", ":")).encode()).hexdigest()


# The typescript workflow also runs the engine tests that read these skill files when only they changed.
REFERENCE_PATHS = ("skills/agent-orchestration/references/", "skills/agent-orchestration/SKILL.md")


def key_paths(workflow, workflow_source):
    """The paths a prior green run must have covered: the suite pathspecs and, for typescript, the skill files."""
    return (*suite_paths(workflow_source), *(REFERENCE_PATHS if workflow == "typescript" else ()))


def suite_paths(workflow_source):
    """Use the literal pathspecs audited by test_engine_workflow.py."""
    parts = workflow_source.decode().split(SUITE_DIFF)
    if len(parts) != 2:
        raise ValueError("cannot identify suite paths")
    lines = parts[1].splitlines()
    paths = []
    for index, line in enumerate(lines):
        match = re.fullmatch(r"\s*'([\w./*-]+)' *(\\)?", line)
        if not match:
            raise ValueError("expected a literal suite pathspec")
        paths.append(match[1])
        if not match[2]:
            if index + 1 < len(lines) and lines[index + 1].strip() == "then":
                return tuple(paths)
            break
    raise ValueError("incomplete suite pathspecs")


def tree_entries(revision):
    entries = {}
    for entry in validation_git("ls-tree", "-rz", "--full-tree", revision).split("\0"):
        if entry:
            info, path = entry.split("\t", 1)
            entries[path] = info
    if any(Path(path).name == ".gitattributes" for path in entries):
        raise ValueError("Git attributes may change checkout or archive inputs")
    return entries


def input_digest(entries, paths):
    selected = []
    for path, info in sorted(entries.items()):
        matches = any(fnmatchcase(path, spec.rstrip("/")) or path.startswith(spec.rstrip("/") + "/") for spec in paths)
        if not matches and not any(spec.startswith(path + "/") for spec in paths):
            continue
        if not re.fullmatch(r"100(?:644|755) blob [0-9a-f]{40}", info):
            raise ValueError("suite input is not a regular Git blob")
        selected.append((path, info))
    return sha256(json.dumps(selected, separators=(",", ":")).encode()).hexdigest()


def typescript_policy_inputs(revision, entries):
    # The ratchet also reads the base. The common case uses a bundled preset
    # and default ignore paths. A different layout needs a full ratchet run.
    if "package.json" in entries or any(
        path != OX_CONFIG and Path(path).name in (".oxlintrc.json", ".oxlintrc.jsonc") for path in entries
    ):
        raise ValueError("unscoped Oxlint policy inputs")
    config = json.loads(validation_git("show", f"{revision}:{OX_CONFIG}"))
    if config.get("extends", []) not in ([], [OX_PRESET]):
        raise ValueError("unscoped Oxlint preset")
    return input_digest(entries, (
        OX_CONFIG, ".eslintignore", "*/.eslintignore", ".swarmready/config-ratchet/", ".swarmready/oxlint-nested/",
    ))


def compute(workflow, base, env):
    head, event = env["GITHUB_SHA"], env["GITHUB_EVENT_NAME"]
    if not SHA.fullmatch(head) or not SHA.fullmatch(base) or validation_git("rev-parse", "HEAD") != head:
        raise ValueError("unverified checkout or base")
    if event == "pull_request" and validation_git("rev-parse", "HEAD^1") != base:
        raise ValueError("PR merge commit has a different base")
    paths = (workflow_path(workflow), PRODUCER)
    if validation_git("diff", "--name-only", "--no-renames", "--ignore-submodules=none", base, head, "--", *paths):
        raise ValueError("validation workflow or producer changed")
    workflow_source, producer = (Path(path).read_bytes() for path in paths)
    runner = [env[name] for name in ("RUNNER_OS", "RUNNER_ARCH", "ImageOS", "ImageVersion")]
    if not all(runner) or runner[0] != "Linux":
        raise ValueError("unknown runner image")
    runtime = [sys.version]
    head_entries = tree_entries(head)
    base_inputs = ""
    if workflow == "validate":
        runtime.append(validation_command("node", "--version").decode())
        head_inputs = input_digest(head_entries, (*GATE_INPUTS, *paths))
        base_inputs = input_digest(tree_entries(base), GATE_BASE)
    else:
        runtime.extend([Path(".nvmrc").read_text().strip(),
                        json.loads(Path("engine/package.json").read_text())["devEngines"]["packageManager"]["version"]])
        head_inputs = input_digest(head_entries, (*key_paths(workflow, workflow_source), *paths))
        if workflow == "typescript":
            policy_base = validation_git("merge-base", base, head)
            policy = typescript_policy_inputs(head, head_entries)
            if policy != typescript_policy_inputs(policy_base, tree_entries(policy_base)):
                raise ValueError("Oxlint policy inputs changed")
            head_inputs = (head_inputs, policy)
    if not all(runtime):
        raise ValueError("unknown runtime")
    return validation_key(head_inputs, base_inputs, runner, runtime, workflow_source + workflow.encode(), producer)


def producer_unchanged(comparison, paths, base):
    files = comparison["files"]
    status, behind = comparison["status"], comparison["behind_by"]
    ancestor = comparison["merge_base_commit"]["sha"]
    if (type(behind) is not int or not SHA.fullmatch(ancestor)
            or comparison["base_commit"]["sha"] != base or not isinstance(files, list) or len(files) >= 300):
        return False
    if status in ("ahead", "identical"):
        if behind != 0 or ancestor != base:
            return False
    elif status == "diverged":
        # GitHub lists changes from the merge base to the PR head. Check
        # the other side as well before trusting the PR's workflow and producer.
        if behind <= 0 or ancestor == base or validation_git(
            "diff", "--name-only", "--no-renames", "--ignore-submodules=none", ancestor, base, "--", *paths,
        ):
            return False
    else:
        return False
    return all(isinstance(file["filename"], str) and file["filename"] not in paths
               and ("previous_filename" not in file or (
                   isinstance(file["previous_filename"], str) and file["previous_filename"] not in paths
               )) for file in files)


def merges_several_prs(event, base, head):
    return event == "merge_group" and int(
        validation_git("rev-list", "--first-parent", "--min-parents=2", "--count", f"{base}..{head}")) > 1


def positive_id(value):
    return type(value) is int and value > 0


def timestamp(value):
    return datetime.fromisoformat(value.replace("Z", "+00:00"))


def fresh(when, now):
    return timedelta(0) <= now - when <= AGE


def run_matches(run, run_id, repo_id, workflow, event, sha):
    return (run["id"] == run_id and run["event"] == event and run["status"] == "completed"
            and run["conclusion"] == "success" and run["path"] == workflow_path(workflow)
            and run["head_sha"] == sha and run["repository"]["id"] == repo_id
            and run["head_repository"]["id"] == repo_id and type(run["run_attempt"]) is int
            and run["run_attempt"] == 1 and (event != "merge_group" or
                                             run["head_branch"].startswith("gh-readonly-queue/main/")))


def verified_jobs(api, run_id, sha, required, created=None):
    response = api(f"actions/runs/{run_id}/attempts/1/jobs?per_page=100")
    jobs = response["jobs"]
    if not isinstance(jobs, list) or type(response["total_count"]) is not int or response["total_count"] != len(jobs):
        return False
    for name, required_steps in required.items():
        matches = [job for job in jobs if job["name"] == name]
        if len(matches) != 1:
            return False
        job = matches[0]
        if job["status"] != "completed" or job["conclusion"] != "success" or job["head_sha"] != sha:
            return False
        for step_name, conclusion in required_steps.items():
            matches = [step for step in job["steps"] if step["name"] == step_name]
            if len(matches) != 1 or matches[0]["status"] != "completed" or matches[0]["conclusion"] != conclusion:
                return False
            if step_name in UPLOAD_STEPS and created is not None and not (
                timestamp(matches[0]["started_at"]) - timedelta(seconds=5)
                <= created <= timestamp(matches[0]["completed_at"]) + timedelta(seconds=60)
            ):
                return False
    return True


def verified_run(api, repo_id, workflow, event, head, base, marker, artifact, now):
    link = artifact.get("workflow_run") or {}
    run_id = link.get("id")
    sha = link.get("head_sha", "")
    if (artifact["name"] != marker or artifact["expired"] is not False or not positive_id(run_id)
            or link.get("repository_id") != repo_id or link.get("head_repository_id") != repo_id
            or not SHA.fullmatch(sha) or (event == "merge_group" and sha != head)):
        return False
    created = timestamp(artifact["created_at"])
    if not fresh(created, now):
        return False

    run = api(f"actions/runs/{run_id}")
    if not run_matches(run, run_id, repo_id, workflow, event, sha):
        return False
    if event == "pull_request" and not producer_unchanged(
        api(f"compare/{base}...{sha}"), (workflow_path(workflow), PRODUCER), base,
    ):
        return False

    job_name, steps = WORKFLOWS[workflow]
    if workflow == "typescript" and event == "pull_request":
        steps += ("Check added comments",)
    required = {job_name: dict.fromkeys((*steps, UPLOADS.get(workflow, UPLOAD)), "success"),
                **PROOF_JOBS.get(workflow, {})}
    return verified_jobs(api, run_id, sha, required, created)


def verified_queue_reuse(api, repo_id, workflow, head, now):
    runs = api(f"actions/workflows/{workflow}.yml/runs?event=merge_group&status=success&head_sha={head}&per_page=5")
    job, steps = WORKFLOWS[workflow]
    selection, aggregate = QUEUE_JOBS[workflow]
    required = {
        selection: QUEUE_SELECTION_STEPS,
        job: dict.fromkeys(steps, "skipped") | {aggregate: "success", UPLOAD: "skipped"},
    }
    if workflow == "typescript":
        required[job]["Check added comments"] = "skipped"
    for run in runs["workflow_runs"]:
        run_id = run["id"]
        if (positive_id(run_id) and run_matches(run, run_id, repo_id, workflow, "merge_group", head)
                and fresh(timestamp(run["created_at"]), now)
                and verified_jobs(api, run_id, head, required)):
            return True
    return False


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
    # The engine workflows skip their full checkout only when the queue's
    # probe verified a marker. Recheck a full PR marker under the push key too.
    return (event == "push" and workflow not in ("validate", "native-engine-host") and bool(artifacts)
            and verified_queue_reuse(api, repo_id, workflow, head, now) and any(
                verified_run(api, repo_id, workflow, "pull_request", head, base, marker, artifact, now)
                for artifact in artifacts
            ))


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
        if args.mode == "probe" and args.workflow == "typescript" and merges_several_prs(event, base, head):
            raise ValueError("fast gates must check the engine marker of each PR in this batch")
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
                if ((pr["action"] == "edited" and (args.workflow != "validate" or env.get("METADATA_ONLY") != "false"))
                        or pr["pull_request"]["head"]["repo"]["id"] != repo_id):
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
