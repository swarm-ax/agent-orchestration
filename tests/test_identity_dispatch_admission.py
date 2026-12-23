"""Command admission before dispatch, escalation and brief compilation."""

from argparse import Namespace
from contextlib import redirect_stdout
import io
import json
import os
from pathlib import Path
import shutil
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._git_repo_fixture import CATALOG, _git, _init_repo, _write_jsonl
from tests.test_identity_shadow_routing import orch, scope_io
from tools import behaviour

setUpModule = isolate_module
OLD = "forge.example/team/alpha"
NEW = OLD + "-core"


class DispatchAdmission(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self.root = Path(folder.name)
        self.checkout = self.root / "alpha"
        self.base, self.head = _init_repo(self.checkout, OLD)
        (self.checkout / ".agents/orchestration.md").write_text("- Repo-name: alpha\n")
        self.assets = self.root / "assets.yaml"
        self.assets.write_text("preferences: {review: {max_rounds: 2}}\n")
        self.path = self.root / "ledger.jsonl"
        self.seed("alpha", OLD + "#41")
        self.escalate = ["escalate", "--repo", str(self.checkout), "--role", "implementer", "--cause", "rework",
                         "--current", "openai:gpt-6-1-terra@medium", "--complexity", "standard", "--risk", "low",
                         "--available", "openai:gpt-6-1-terra,openai:gpt-6-2-sol,anthropic:claude-opus-5-5"]
        self.select = ["select", "--role", "orchestrator", "--repo-dir", str(self.checkout), "--repo", "alpha",
                       "--coordination", "1", "--available", "openai:gpt-6-3-astra,anthropic:claude-opus-5-5"]
        obs = self.root / "observed.json"
        obs.write_text(json.dumps(dict(runId="run-api", providerInstanceId="openai", model="gpt-6-2-sol",
                                       options=[{"id": "effort", "value": "high"}])))
        self.dispatch = ["dispatch-check", "--role", "orchestrator", "--repo-dir", str(self.checkout),
                         "--expected", "openai:gpt-6-2-sol@high", "--observed", str(obs)]

    def seed(self, repo, ref, count=2):
        _write_jsonl(self.path, [dict(event="review-round", repo=repo, ref=ref, result="findings",
                                      ref_identity=orch._refs.resolve_ref(orch, ref, repo, {OLD}),
                                      base=self.base, head=self.head, dirty=False, finding_classes={"security": 1}, run_id=f"prior-{i}") for i in range(count)])

    def held(self, args, ref, expected, catalog=CATALOG):
        before = self.path.read_bytes()
        with redirect_stdout(io.StringIO()) as out:
            rc = orch.main([*args, "--ref", ref, "--assets", str(self.assets), "--ledger", str(self.path),
                            "--catalog", str(catalog)])
        self.assertEqual(rc, 3, out.getvalue())
        self.assertIn(expected, out.getvalue())
        self.assertEqual(self.path.read_bytes(), before)

    def test_update_conflict_on_unverified_subject(self):
        cap = orch._sibling_module("orch_review_cap")
        base, head = "a" * 40, "b" * 40
        for ref in ("#41", "forge.example/test/checkout#41", "EX-7"):
            with self.subTest(ref=ref):
                _write_jsonl(self.path, [dict(event="select", role="reviewer", repo="example", ref=ref,
                                             cycle="cyc-1", run_id="sel-existing", worker_run="w-existing",
                                             base=base, head=head)])
                args = Namespace(cmd="dispatch-check", role="reviewer", repo_name="example", ref=ref,
                                 final_review=True, selection="sel-other", ledger=str(self.path), assets=str(self.assets))
                with orch._refs.change_input(orch, args), redirect_stdout(io.StringIO()):
                    hold = cap._update_conflict(orch, str(self.path), "example", {}, {"cycle": "cyc-1"},
                                                args.selection, "w-other", base, head)
                self.assertEqual(hold, "rerun dispatch-check --final-review with --selection=sel-existing and --worker-run=w-existing")

    def test_moved(self):
        _git(self.checkout, "remote", "set-url", "origin", f"https://{NEW}.git")
        for args in (self.escalate + ["--repo-name", "alpha"], self.select + ["--run-id", "orch-sel-1"], self.dispatch):
            with self.subTest(command=args[0]):
                self.seed("alpha", OLD + "#41")
                self.held(args, NEW + "#41", "preferences.review.repo_transfers")

    def test_conflict(self):
        self.seed("checkout2", "EX-7")
        self.held(self.escalate + ["--repo-name", "other"], "EX-7", "review-round --cap")

    def test_invalid_transfer(self):
        self.assets.write_text(json.dumps({"preferences": {"review": {"repo_transfers": {OLD: OLD}}}}))
        self.held(self.escalate + ["--repo-name", "alpha"], OLD + "#41", "repair preferences.review.repo_transfers")

    def test_policy_project(self):
        self.held(self.escalate, f"https://{OLD}/pull/41", "correct-identity")
        self.held(self.escalate, OLD + "#41", "review-round --cap")

    def test_projection_error(self):
        with patch.object(scope_io, "project_ledger_scope", side_effect=RuntimeError):
            for args in (self.escalate + ["--dry-run"], self.select, self.select + ["--run-id", "orch-1"], self.dispatch):
                with self.subTest(args=args):
                    self.path.write_bytes(b"")
                    self.held(args, OLD + "#41", "restore access")

    def test_first_projection_at_write_still_checks_moves(self):
        _git(self.checkout, "remote", "set-url", "origin", f"https://{NEW}.git")
        args = Namespace(cmd="dispatch-check", ref=NEW + "#41", repo="alpha", repo_dir=str(self.checkout),
                         ledger=str(self.path), assets=str(self.assets))
        before = self.path.read_bytes()
        with orch._refs.change_input(orch, args), redirect_stdout(io.StringIO()):
            with self.assertRaisesRegex(ValueError, "repo_transfers"):
                orch._append_ledger(str(self.path), {"event": "dispatch-check", "ref": args.ref, "repo": "alpha"})
        self.assertEqual(self.path.read_bytes(), before)

    def launch_fixture(self):
        root = Path(__file__).resolve().parents[1]
        fixture = root / Path(behaviour.HAPPY_PATHS).parent / "happy-path-inputs/brief-dispatch"
        shutil.copytree(fixture, self.root, dirs_exist_ok=True)
        spec = self.root / "dispatch.launch.yaml"
        spec.write_text(spec.read_text().replace("repo: .", "repo: alpha"))
        inputs = root / behaviour.FIXTURES / "inputs"
        shutil.copyfile(inputs / "pools.yaml", self.assets)
        catalog = inputs / "catalog.yaml"
        args = ["launch", str(spec), "--no-probe", "--harness", "fixture-harness"]
        return args, catalog

    def test_implicit_git_project_without_policy(self):
        (self.checkout / ".agents/orchestration.md").unlink()
        launch, catalog = self.launch_fixture()
        spec = Path(launch[1])
        spec.write_text(spec.read_text().replace("brief_inputs:", "brief:"))
        escalate = [self.escalate[0], *self.escalate[3:]]
        self.addCleanup(os.chdir, Path.cwd())
        for remote, repo, ref, expected in (
            ("forge.example/newteam/alpha", "alpha", OLD + "#88", "preferences.review.repo_transfers"),
            (NEW, "alpha", OLD + "#88", "name the canonical project"),
            (OLD, "other", "EX-7", "review-round --cap"),
        ):
            _git(self.checkout, "remote", "set-url", "origin", f"https://{remote}.git")
            for args, cat, cwd in ((launch, catalog, self.root), (escalate, CATALOG, self.checkout)):
                with self.subTest(command=args[0], remote=remote):
                    os.chdir(cwd)
                    self.seed(repo, ref, count=1)
                    self.held(args, ref.replace(OLD, remote), expected, cat)
                    self.assertFalse((self.root / "dispatch.payload.txt").exists())

    def test_handwritten_launch_outside_git_has_no_inferred_project(self):
        args, catalog = self.launch_fixture()
        spec = Path(args[1])
        (self.root / "AGENTS.md").unlink()
        spec.write_text(spec.read_text().replace("repo: alpha", "repo: .").replace("brief_inputs:", "brief:"))
        with patch.object(scope_io, "project_ledger_scope", wraps=scope_io.project_ledger_scope) as project, redirect_stdout(io.StringIO()) as out:
            rc = orch.main([*args, "--ref", "EX-77", "--assets", str(self.assets), "--ledger", str(self.path),
                            "--catalog", str(catalog)])
            self.assertEqual(rc, 0, out.getvalue())
            self.assertIsNone(project.call_args.kwargs["repo_name"])

    def test_handwritten_launch_uses_policy_in_renamed_checkout(self):
        args, catalog = self.launch_fixture()
        self.checkout.rename(self.root / "wt-rename-test")
        spec = Path(args[1])
        spec.write_text(spec.read_text().replace("repo: alpha", "repo: wt-rename-test").replace("brief_inputs:", "brief:"))
        for ref in ("EX-77", OLD + "#77"):
            with self.subTest(ref=ref), redirect_stdout(io.StringIO()) as out:
                _write_jsonl(self.path, [dict(event="review-round", repo="alpha", ref=ref, result="findings",
                                              base=self.base, head=self.head, run_id="prior", finding_classes={"security": 1})])
                rc = orch.main([*args, "--ref", ref, "--assets", str(self.assets), "--ledger", str(self.path),
                                "--catalog", str(catalog)])
                self.assertEqual(rc, 0, out.getvalue())

    def test_launch(self):
        args, catalog = self.launch_fixture()
        payload = self.root / "dispatch.payload.txt"
        rounds = orch._sibling_module("orch_review_rounds")
        bridge = orch._sibling_module("orch_brief_bridge")
        self.enterContext(patch.object(bridge, "brief_engine", return_value=["engine"]))

        def check_history(*args):
            rows = rounds._review_rows(orch, str(self.path), "alpha", "EX-21", aliases={}, strict=True,
                                       defer_range_diff_validation=True)
            self.assertEqual([row["finding_classes"] for row in rows], [{"security": 1}])
            raise ValueError("stop before compiling")

        _write_jsonl(self.path, [dict(event="review-round", repo="alpha", ref="EX-21", result="findings",
                                      base=self.base, head=self.head, dirty=False, run_id="prior", finding_classes={"security": 1})])
        with patch.object(bridge, "compile_payload", side_effect=check_history) as compile_brief, redirect_stdout(io.StringIO()):
            orch.main([*args, "--ref", "EX-21", "--assets", str(self.assets), "--ledger", str(self.path),
                       "--catalog", str(catalog)])
            compile_brief.assert_called_once()
        _git(self.checkout, "remote", "set-url", "origin", f"https://{NEW}.git")
        for repo, ref, target, expected in (("alpha", OLD + "#41", NEW + "#41", "repo_transfers"),
                                             ("other", "EX-7", "EX-7", "review-round --cap")):
            with self.subTest(ref=ref):
                self.seed(repo, ref)
                payload.write_text("<!-- orch.py launch payload -->\nstale")
                self.held(args, target, expected, catalog)
                self.assertFalse(payload.exists())
        with patch.object(scope_io, "project_ledger_scope", side_effect=RuntimeError):
            self.held(args, "EX-21", "restore access", catalog)
