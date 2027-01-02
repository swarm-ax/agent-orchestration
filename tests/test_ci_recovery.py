"""Recovery template, vendored runtime, and offline workflow contract."""

from pathlib import Path
import ast
import os
import shutil
import subprocess
import tempfile
import textwrap
import unittest

ROOT = Path(__file__).resolve().parent.parent
RUNTIME = ROOT / ".github/swarmready/ci-recovery"


class CIRecoveryTests(unittest.TestCase):
    def test_offline_retry_and_freshness_contract(self):
        node = shutil.which("node")
        if not node:
            self.skipTest("Node.js is required for the upstream CI recovery contract")
        result = subprocess.run([node, str(RUNTIME / "contract.test.mjs")], capture_output=True, text=True, timeout=30)
        self.assertEqual(result.returncode, 0, result.stdout + result.stderr)

    def test_runtime_matches_the_pinned_installed_package(self):
        node_modules = ROOT / "engine/node_modules"
        if not node_modules.is_dir():
            self.skipTest("engine dependencies are not installed")
        package_root = node_modules / "@swarm-ax/swarmready-tools"
        package = package_root / "dist/ci-recovery"
        self.assertTrue(package.is_dir(), f"missing {package}; run bash scripts/worktree-setup.sh")
        for name in ("classifier.js", "flaky-artifact.js", "github-zip.js", "github.js"):
            with self.subTest(name=name):
                source = package / name
                self.assertTrue(source.is_file(), f"missing {source}")
                self.assertEqual((RUNTIME / name).read_bytes(), source.read_bytes())
        license_source = package_root / "LICENSE"
        self.assertTrue(license_source.is_file(), f"missing {license_source}")
        self.assertEqual((RUNTIME / "LICENSE").read_bytes(), license_source.read_bytes())

    def test_workflow_scopes_recovery_to_the_existing_pr_policy(self):
        workflow = (ROOT / ".github/workflows/ci-recovery.yml").read_text()
        self.assertIn("vars.AO_PR_RECOVERY != 'off'", workflow)
        self.assertIn("github.event.workflow_run.run_attempt == 1", workflow)
        self.assertIn("github.event.workflow_run.head_repository.full_name == github.repository", workflow)
        self.assertIn("github.js .github/swarmready/ci-recovery/signatures.json", workflow)
        recover = workflow.split("  recover:\n", 1)[1].split("  find-flaky-evidence:\n", 1)[0]
        probe = workflow.split("  find-flaky-evidence:\n", 1)[1].split("  record-flaky:\n", 1)[0]
        probe_guard = probe.split("    permissions:\n", 1)[0]
        record = workflow.split("  record-flaky:\n", 1)[1]
        self.assertIn("pull-requests: read", recover)
        self.assertIn("github.event.workflow_run.event == 'pull_request'", recover)
        self.assertIn(
            "(github.event.workflow_run.conclusion == 'failure' || github.event.workflow_run.conclusion == 'timed_out')",
            recover,
        )
        self.assertNotIn("conclusion == 'cancelled'", recover)
        self.assertNotIn("conclusion == 'skipped'", recover)
        self.assertNotIn("conclusion == 'success'", recover)
        self.assertNotIn("merge_group", recover)
        self.assertIn("github.event.workflow_run.event == 'merge_group'", probe_guard)
        self.assertIn("github.event.workflow_run.conclusion == 'success'", probe_guard)
        self.assertIn(
            "(github.event.workflow_run.run_attempt > 1 || "
            "(github.event.workflow_run.run_attempt == 1 && "
            "github.event.workflow_run.name == 'TypeScript' && "
            "github.event.workflow_run.path == '.github/workflows/typescript.yml'))",
            probe_guard,
        )
        self.assertIn("    permissions:\n      actions: read\n", probe)
        self.assertNotIn("issues: write", recover)
        self.assertNotIn("issues: write", probe)
        self.assertNotIn("actions: write", probe + record)
        self.assertIn("    permissions:\n      actions: read\n      contents: read\n      issues: write\n", record)
        self.assertIn("SWARMREADY_CI_OPERATION: record", record)
        for name in ("actionlint", "concurrency", "maintenance", "native-engine", "typescript", "validate"):
            self.assertIn(f".github/workflows/{name}.yml", workflow)

    def test_find_flaky_evidence_guard_keeps_reruns_for_all_workflows_and_scopes_attempt_1_to_typescript(self):
        workflow = (ROOT / ".github/workflows/ci-recovery.yml").read_text()
        probe_block = workflow.split("  find-flaky-evidence:\n", 1)[1].split("    permissions:\n", 1)[0]
        expr = " ".join(line.strip() for line in probe_block.split("if: >-\n", 1)[1].splitlines())
        py_expr = (
            expr.replace("&&", " and ")
            .replace("||", " or ")
            .replace("vars.AO_PR_RECOVERY", "ao_pr_recovery")
            .replace("github.event.workflow_run.head_repository.full_name", "head_repo")
            .replace("github.repository", "repo")
            .replace("github.event.workflow_run.conclusion", "conclusion")
            .replace("github.event.workflow_run.event", "event")
            .replace("github.event.workflow_run.run_attempt", "run_attempt")
            .replace("github.event.workflow_run.name", "name")
            .replace("github.event.workflow_run.path", "path")
        )
        cases = (
            ("Native engine", ".github/workflows/native-engine.yml", "pull_request", "success", 2, True),
            ("validate", ".github/workflows/validate.yml", "merge_group", "success", 2, True),
            ("Native engine", ".github/workflows/native-engine.yml", "pull_request", "success", 1, False),
            ("validate", ".github/workflows/validate.yml", "pull_request", "success", 1, False),
            ("TypeScript", ".github/workflows/typescript.yml", "pull_request", "success", 1, True),
            ("TypeScript", ".github/workflows/typescript.yml", "merge_group", "success", 1, True),
            ("TypeScript", ".github/workflows/typescript.yml", "pull_request", "success", 2, True),
            ("TypeScript", ".github/workflows/other.yml", "pull_request", "success", 1, False),
            ("Other", ".github/workflows/typescript.yml", "pull_request", "success", 1, False),
            ("TypeScript", ".github/workflows/typescript.yml", "push", "success", 1, False),
            ("TypeScript", ".github/workflows/typescript.yml", "pull_request", "failure", 1, False),
        )
        def eval_node(node, env):
            if isinstance(node, ast.Expression):
                return eval_node(node.body, env)
            if isinstance(node, ast.BoolOp):
                values = (bool(eval_node(v, env)) for v in node.values)
                return all(values) if isinstance(node.op, ast.And) else any(values)
            if isinstance(node, ast.Compare) and len(node.ops) == 1:
                left, op, right = eval_node(node.left, env), node.ops[0], eval_node(node.comparators[0], env)
                if isinstance(op, ast.Eq):
                    return left == right
                if isinstance(op, ast.NotEq):
                    return left != right
                if isinstance(op, ast.Gt):
                    return left > right
            if isinstance(node, ast.Name):
                return env[node.id]
            if isinstance(node, ast.Constant):
                return node.value
            raise AssertionError(f"unsupported expression node: {ast.dump(node)}")

        tree = ast.parse(py_expr, mode="eval")
        for name, path, event, conclusion, run_attempt, expected in cases:
            with self.subTest(name=name, path=path, event=event, conclusion=conclusion, run_attempt=run_attempt):
                actual = bool(eval_node(tree, {
                    "ao_pr_recovery": "",
                    "head_repo": "o/r",
                    "repo": "o/r",
                    "conclusion": conclusion,
                    "event": event,
                    "run_attempt": run_attempt,
                    "name": name,
                    "path": path,
                }))
                self.assertEqual(actual, expected)

    def test_new_exception_fragments_are_visible_in_the_job_summary(self):
        workflow = (ROOT / ".github/workflows/typescript.yml").read_text()
        start = workflow.index("          # Provisional pending swarm-ax/swarmready#306")
        end = workflow.index("          pnpm exec swarmready-config-ratchet", start)
        script = textwrap.dedent(workflow[start:end])
        with tempfile.TemporaryDirectory(prefix="ao-summary-") as folder:
            root = Path(folder)
            subprocess.run(["git", "init", "-q", folder], check=True)
            (root / "engine").mkdir()
            ratchet = root / ".swarmready/config-ratchet/existing.json"
            ratchet.parent.mkdir(parents=True)
            ratchet.write_text("{}")
            subprocess.run(["git", "-C", folder, "add", "."], check=True)
            subprocess.run(["git", "-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                            "commit", "-qm", "base"], check=True)
            base = subprocess.check_output(["git", "-C", folder, "rev-parse", "HEAD"], text=True).strip()
            ratchet.write_text('{"changed":true}')
            added_ratchet = ratchet.parent / "new.json"
            added_ratchet.write_text("{}")
            nested = root / ".swarmready/oxlint-nested/new.json"
            nested.parent.mkdir(parents=True)
            nested.write_text("{}")
            subprocess.run(["git", "-C", folder, "add", "."], check=True)
            subprocess.run(["git", "-C", folder, "-c", "user.name=Test", "-c", "user.email=test@example.invalid",
                            "commit", "-qm", "candidate"], check=True)
            summary = root / "summary"
            env = {**os.environ, "CANDIDATE_BASE": base, "GITHUB_STEP_SUMMARY": str(summary)}
            subprocess.run(["bash", "-eo", "pipefail", "-c", script], cwd=root / "engine", env=env, check=True)
            text = summary.read_text()
            self.assertIn(".swarmready/config-ratchet/new.json", text)
            self.assertIn(".swarmready/oxlint-nested/new.json", text)
            self.assertNotIn("existing.json", text)


if __name__ == "__main__":
    unittest.main()
