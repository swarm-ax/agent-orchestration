"""Tests for #606 / #492 plan state preferences, by-ref lookup, critical-path ordering and overlap."""

import json
import os
import shutil
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ORCH = ROOT / "skills" / "agent-orchestration" / "scripts" / "orch.py"
ASSETS_EXAMPLE = ROOT / "skills" / "agent-orchestration" / "assets" / "assets.example.yaml"


def _write_assets(path: Path, *, state: str = "markdown", overlap: str = "advisory") -> None:
    text = ASSETS_EXAMPLE.read_text(encoding="utf-8")
    text = text.replace("    state: markdown", f"    state: {state}", 1)
    text = text.replace("    overlap: advisory", f"    overlap: {overlap}", 1)
    path.write_text(text, encoding="utf-8")


def _write_plan(path: Path, rows: list[str]) -> None:
    content = "\n".join([
        "# Sample plan",
        "",
        "## Current state",
        "| ID | Item | State | PR / issue | Needs owner | After | Note | Updated |",
        "| --- | --- | --- | --- | --- | --- | --- | --- |",
        *rows,
        "",
    ])
    path.write_text(content, encoding="utf-8")


def _run_orch(assets: Path, *args: str) -> subprocess.CompletedProcess[str]:
    env = dict(os.environ)
    env["AGENT_ORCHESTRATION_ASSETS"] = str(assets)
    env["AO_ENGINE"] = "python"
    return subprocess.run(
        [sys.executable, str(ORCH), *args],
        env=env,
        capture_output=True,
        text=True,
        check=False,
    )


class PlansStateAndByRefTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="orch-plans-state-")
        self.dir = Path(self.tmp.name)
        self.assets = self.dir / "assets.yaml"
        self.plans = self.dir / "plans"
        self.plans.mkdir()
        self.plan = self.plans / "sample.md"
        _write_assets(self.assets)

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_by_ref_lookup_matches_variants_without_grep(self) -> None:
        _write_plan(self.plan, [
            "| item-a | First item | pending | #492 | no | | | |",
            "| item-b | Second item | in progress | org/repo#492 | no | | | |",
            "| item-c | URL item | pending | https://github.com/other/repo/pull/492 | no | | | |",
            "| item-d | PR style | done | PR-606, #700 | no | | | |",
        ])

        for ref, expected in [
            ("#492", ["item-a", "item-b", "item-c"]),
            ("PR-492", ["item-a", "item-b", "item-c"]),
            ("org/repo#492", ["item-a", "item-b"]),
            ("https://github.com/other/repo/issues/492", ["item-a", "item-c"]),
            ("#606", ["item-d"]),
            ("ITEM-B", ["item-b"]),
            ("#999", []),
        ]:
            with self.subTest(ref=ref):
                res = _run_orch(
                    self.assets,
                    "item",
                    str(self.plan),
                    "--by-ref",
                    ref,
                    "--json",
                    "--assets",
                    str(self.assets),
                )
                self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
                payload = json.loads(res.stdout)
                data = payload.get("data", payload)
                self.assertEqual([m["id"] for m in data["matches"]], expected)

    def test_ready_orders_by_critical_path_and_respects_overlap_modes(self) -> None:
        _write_plan(self.plan, [
            "| leaf | Standalone task | pending | org/repo#42 | no | | | |",
            "| head | Chain head task | pending | #42 | no | | | |",
            "| mid | Chain mid task | pending | #88 | no | head | | |",
            "| tail | Chain tail task | pending | #89 | no | mid | | |",
            "| other | Other repo task | pending | other/repo#42 | no | | | |",
            "| done-item | Finished task | done | org/repo#42 | no | | | |",
        ])

        # Default advisory mode: critical path puts head before leaf, prints overlap warning, exits 0.
        res_adv = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(res_adv.returncode, 0, res_adv.stdout + res_adv.stderr)
        ready_ids = [
            line.split()[1]
            for line in res_adv.stdout.splitlines()
            if line.startswith("ready: ")
        ]
        self.assertEqual(ready_ids, ["head", "leaf", "other"])
        self.assertIn("overlap (advisory): org/repo#42 shared by leaf, head", res_adv.stdout)
        self.assertIn("overlap (advisory): other/repo#42 shared by head, other", res_adv.stdout)

        # Off mode suppresses overlap warning.
        _write_assets(self.assets, state="markdown", overlap="off")
        res_off = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(res_off.returncode, 0, res_off.stdout + res_off.stderr)
        self.assertNotIn("overlap (", res_off.stdout)

        # Hold mode exits non-zero and prints hold action.
        _write_assets(self.assets, state="markdown", overlap="hold")
        res_hold = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(res_hold.returncode, 1, res_hold.stdout + res_hold.stderr)
        self.assertIn("overlap (hold): org/repo#42 shared by leaf, head", res_hold.stdout)
        self.assertIn("preferences.plans.overlap", res_hold.stdout)

    def test_markdown_rollback_and_assets_validation(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #10 | no | | | |",
        ])
        _write_assets(self.assets, state="markdown", overlap="advisory")
        res = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("ready: a First", res.stdout)

        # Invalid plans.state / plans.overlap rejected by assets check.
        _write_assets(self.assets, state="invalid-mode", overlap="invalid-overlap")
        check = _run_orch(self.assets, "check", "--assets", str(self.assets))
        self.assertNotEqual(check.returncode, 0)
        self.assertIn("preferences.plans.state", check.stdout + check.stderr)
        self.assertIn("preferences.plans.overlap", check.stdout + check.stderr)

    def test_malformed_markers_fail_closed(self) -> None:
        self.plan.write_text(
            "\n".join([
                "# Sample plan",
                "",
                "## Current state",
                "<!-- orch:items:start -->",
                "| ID | Item | State | PR / issue | Needs owner | After | Note | Updated |",
                "| --- | --- | --- | --- | --- | --- | --- | --- |",
                "| a | First | pending | #10 | no | | | |",
                "<!-- orch:items:broken -->",
                "",
            ]),
            encoding="utf-8",
        )
        res_ready = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertNotEqual(res_ready.returncode, 0)
        self.assertIn("malformed orch:items marker", res_ready.stdout + res_ready.stderr)

        res_lookup = _run_orch(
            self.assets, "item", str(self.plan), "--by-ref", "#10", "--json", "--assets", str(self.assets),
        )
        self.assertNotEqual(res_lookup.returncode, 0)
        self.assertIn("malformed orch:items marker", res_lookup.stdout + res_lookup.stderr)

    def test_overlap_hold_blocks_dispatch_reservation(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
            "| b | Second | pending | #42 | no | | | |",
        ])
        _write_assets(self.assets, state="markdown", overlap="hold")
        blocked = _run_orch(
            self.assets, "item", str(self.plan), "a", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("overlap (hold)", blocked.stdout + blocked.stderr)

        _write_assets(self.assets, state="markdown", overlap="advisory")
        allowed = _run_orch(
            self.assets, "item", str(self.plan), "a", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertEqual(allowed.returncode, 0, allowed.stdout + allowed.stderr)

    def test_atomic_by_ref_update_single_multi_and_missing(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | org/repo#42 | no | | | |",
            "| b | Second | pending | other/repo#42 | no | | | |",
            "| c | Third | pending | #99 | no | | | |",
        ])
        multi = _run_orch(
            self.assets, "item", str(self.plan), "--by-ref", "#42", "--state", "done", "--assets", str(self.assets),
        )
        self.assertNotEqual(multi.returncode, 0)
        self.assertIn("a, b", multi.stdout + multi.stderr)

        missing = _run_orch(
            self.assets, "item", str(self.plan), "--by-ref", "#999", "--state", "done", "--assets", str(self.assets),
        )
        self.assertNotEqual(missing.returncode, 0)

        single = _run_orch(
            self.assets, "item", str(self.plan), "--by-ref", "org/repo#42", "--state", "done", "--assets", str(self.assets),
        )
        self.assertEqual(single.returncode, 0, single.stdout + single.stderr)
        self.assertIn("| a | First | done |", self.plan.read_text(encoding="utf-8"))

    def test_markdown_links_extract_url_for_lookup_and_overlap(self) -> None:
        _write_plan(self.plan, [
            "| linked | Linked PR | pending | [#42](https://github.com/org/repo/pull/42) | no | | | |",
            "| plain | Plain ref | pending | org/repo#42 | no | | | |",
            "| other | Other repo | pending | [#42](https://github.com/other/repo/issues/42) | no | | | |",
        ])
        res = _run_orch(
            self.assets, "item", str(self.plan), "--by-ref", "org/repo#42", "--json", "--assets", str(self.assets),
        )
        self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
        data = json.loads(res.stdout).get("data", {})
        self.assertEqual([m["id"] for m in data["matches"]], ["linked", "plain"])

        ready = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(ready.returncode, 0, ready.stderr + ready.stdout)
        self.assertIn("overlap (advisory): org/repo#42 shared by linked, plain", ready.stdout)
        self.assertNotIn("other/repo#42", ready.stdout)

    def test_critical_path_handles_1100_item_chain_iteratively(self) -> None:
        rows = [
            f"| n{i} | Item {i} | pending | | no | {'n' + str(i - 1) if i > 0 else ''} | | |"
            for i in range(1100)
        ]
        _write_plan(self.plan, rows)
        res = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(res.returncode, 0, res.stdout + res.stderr)
        self.assertIn("ready: n0 Item 0", res.stdout)

    def test_structured_mode_keeps_catalog_in_sync_across_item_update(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
        ])
        _write_assets(self.assets, state="structured", overlap="advisory")
        cli = ROOT / "engine" / "src/cli.ts"
        init = subprocess.run(
            ["node", str(cli), "plan", "sync", "--file", str(self.plan), "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(init.returncode, 0, init.stderr + init.stdout)

        upd = _run_orch(
            self.assets, "item", str(self.plan), "a", "--state", "done", "--assets", str(self.assets),
        )
        self.assertEqual(upd.returncode, 0, upd.stderr + upd.stdout)
        self.assertIn("| done |", self.plan.read_text(encoding="utf-8"))

        after = subprocess.run(
            ["node", str(cli), "plan", "sync", "--file", str(self.plan), "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(after.returncode, 0, after.stderr + after.stdout)
        self.assertEqual(json.loads(after.stdout)["status"], "synced")

    def test_structured_mode_rejects_unsupported_new_item_without_diverging(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
        ])
        _write_assets(self.assets, state="structured", overlap="advisory")
        cli = ROOT / "engine" / "src/cli.ts"
        init = subprocess.run(
            ["node", str(cli), "plan", "sync", "--file", str(self.plan), "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(init.returncode, 0, init.stderr + init.stdout)

        bad = _run_orch(
            self.assets, "item", str(self.plan), "Second item", "--new", "--assets", str(self.assets),
        )
        self.assertNotEqual(bad.returncode, 0)
        self.assertIn("rollback", bad.stdout + bad.stderr)
        self.assertNotIn("Second item", self.plan.read_text(encoding="utf-8"))

        after = subprocess.run(
            ["node", str(cli), "plan", "sync", "--file", str(self.plan), "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(after.returncode, 0, after.stderr + after.stdout)
        self.assertEqual(json.loads(after.stdout)["status"], "synced")

    def test_markdown_preference_establishes_rollback_before_editing_synced_plan(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
        ])
        cli = ROOT / "engine" / "src/cli.ts"
        init = subprocess.run(
            ["node", str(cli), "plan", "sync", "--file", str(self.plan), "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(init.returncode, 0, init.stderr + init.stdout)

        _write_assets(self.assets, state="markdown", overlap="advisory")
        upd = _run_orch(
            self.assets, "item", str(self.plan), "a", "--state", "done", "--assets", str(self.assets),
        )
        self.assertEqual(upd.returncode, 0, upd.stderr + upd.stdout)
        self.assertIn("| done |", self.plan.read_text(encoding="utf-8"))

        rb = subprocess.run(
            ["node", str(cli), "plan", "sync", "--file", str(self.plan), "--rollback", "--json"],
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertEqual(rb.returncode, 0, rb.stderr + rb.stdout)
        self.assertEqual(json.loads(rb.stdout)["reason"], "Markdown rollback is active")

    def test_skill_only_install_fails_closed_with_actionable_message(self) -> None:
        fake_home = self.dir / "skill-home"
        installed_skill = fake_home / ".agents" / "skills" / "agent-orchestration"
        shutil.copytree(ROOT / "skills" / "agent-orchestration", installed_skill)
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
        ])
        _write_assets(self.assets, state="structured", overlap="advisory")
        env = dict(os.environ)
        env["HOME"] = str(fake_home)
        env["AGENT_ORCHESTRATION_ASSETS"] = str(self.assets)
        env["AO_ENGINE"] = "python"
        env.pop("AO_ENGINE_DIR", None)
        env.pop("ORCH_BIN", None)
        res = subprocess.run(
            [
                sys.executable,
                str(installed_skill / "scripts" / "orch.py"),
                "item",
                str(self.plan),
                "a",
                "--state",
                "done",
                "--assets",
                str(self.assets),
            ],
            env=env,
            capture_output=True,
            text=True,
            check=False,
        )
        self.assertNotEqual(res.returncode, 0)
        self.assertIn("AO_ENGINE_DIR", res.stdout + res.stderr)
        self.assertIn("markdown", res.stdout + res.stderr)

    def test_python_respects_shared_cas_lock(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
        ])
        lock_file = Path(f"{self.plan}.items.cas.lock")
        lock_file.write_text("held", encoding="utf-8")
        try:
            res = _run_orch(
                self.assets, "item", str(self.plan), "a", "--state", "done", "--assets", str(self.assets),
            )
            self.assertNotEqual(res.returncode, 0)
            self.assertIn("locked by another writer", res.stdout + res.stderr)
            self.assertIn("| pending |", self.plan.read_text(encoding="utf-8"))
        finally:
            lock_file.unlink(missing_ok=True)


if __name__ == "__main__":
    unittest.main()
