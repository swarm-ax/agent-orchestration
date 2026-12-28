"""Recovery template, vendored runtime, and offline workflow contract."""

from pathlib import Path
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
        package = ROOT / "engine/node_modules/@swarm-ax/swarmready/dist/ci-recovery"
        if not package.is_dir():
            self.skipTest("engine dependencies are not installed")
        for name in ("classifier.js", "github.js"):
            with self.subTest(name=name):
                self.assertEqual((RUNTIME / name).read_bytes(), (package / name).read_bytes())
        self.assertEqual((RUNTIME / "LICENSE").read_bytes(), (package.parent.parent / "LICENSE").read_bytes())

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
        self.assertIn("github.event.workflow_run.name == 'TypeScript'", probe_guard)
        self.assertIn("github.event.workflow_run.path == '.github/workflows/typescript.yml'", probe_guard)
        self.assertNotIn("run_attempt > 1", probe_guard)
        self.assertIn("    permissions:\n      actions: read\n", probe)
        self.assertNotIn("issues: write", recover)
        self.assertNotIn("issues: write", probe)
        self.assertNotIn("actions: write", probe + record)
        self.assertIn("    permissions:\n      actions: read\n      contents: read\n      issues: write\n", record)
        self.assertIn("SWARMREADY_CI_OPERATION: record", record)
        for name in ("actionlint", "concurrency", "maintenance", "native-engine", "typescript", "validate"):
            self.assertIn(f".github/workflows/{name}.yml", workflow)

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
