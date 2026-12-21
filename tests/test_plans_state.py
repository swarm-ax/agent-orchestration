"""Tests for #492 by-ref lookup/update, iterative critical-path ready ordering and overlap modes."""

import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
ORCH = ROOT / "skills" / "agent-orchestration" / "scripts" / "orch.py"
ASSETS_EXAMPLE = ROOT / "skills" / "agent-orchestration" / "assets" / "assets.example.yaml"


def _write_assets(path: Path, *, overlap: str = "advisory") -> None:
    text = ASSETS_EXAMPLE.read_text(encoding="utf-8")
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


class PlansQueriesAndByRefTests(unittest.TestCase):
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
            ("org/repo#492", ["item-b"]),
            ("https://github.com/other/repo/issues/492", ["item-c"]),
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

        _write_assets(self.assets, overlap="off")
        res_off = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(res_off.returncode, 0, res_off.stdout + res_off.stderr)
        self.assertNotIn("overlap (", res_off.stdout)

        _write_assets(self.assets, overlap="hold")
        res_hold = _run_orch(self.assets, "item", "ready", str(self.plan), "--assets", str(self.assets))
        self.assertEqual(res_hold.returncode, 1, res_hold.stdout + res_hold.stderr)
        self.assertIn("overlap (hold): org/repo#42 shared by leaf, head", res_hold.stdout)
        self.assertIn("preferences.plans.overlap", res_hold.stdout)

    def test_assets_check_validates_plans_overlap(self) -> None:
        _write_assets(self.assets, overlap="invalid-overlap")
        check = _run_orch(self.assets, "check", "--assets", str(self.assets))
        self.assertNotEqual(check.returncode, 0)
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

        res_dispatch = _run_orch(
            self.assets, "item", str(self.plan), "a", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertNotEqual(res_dispatch.returncode, 0)
        self.assertIn("malformed orch:items marker", res_dispatch.stdout + res_dispatch.stderr)

    def test_overlap_hold_blocks_dispatch_reservation(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
            "| b | Second | pending | #42 | no | | | |",
        ])
        _write_assets(self.assets, overlap="hold")
        blocked = _run_orch(
            self.assets, "item", str(self.plan), "a", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertNotEqual(blocked.returncode, 0)
        self.assertIn("overlap (hold)", blocked.stdout + blocked.stderr)

        _write_assets(self.assets, overlap="advisory")
        allowed = _run_orch(
            self.assets, "item", str(self.plan), "a", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertEqual(allowed.returncode, 0, allowed.stdout + allowed.stderr)
        self.assertIn("overlap (advisory): #42 shared by a, b", allowed.stdout)

        _write_assets(self.assets, overlap="off")
        silent = _run_orch(
            self.assets, "item", str(self.plan), "b", "--dispatch", "step-2", "--assets", str(self.assets),
        )
        self.assertEqual(silent.returncode, 0, silent.stdout + silent.stderr)
        self.assertNotIn("overlap (", silent.stdout)

        _write_assets(self.assets, overlap="hold")
        reconciled = _run_orch(
            self.assets,
            "item",
            str(self.plan),
            "a",
            "--dispatch",
            "step-other",
            "--assets",
            str(self.assets),
        )
        self.assertEqual(reconciled.returncode, 0, reconciled.stdout + reconciled.stderr)
        self.assertNotIn("overlap (hold)", reconciled.stdout + reconciled.stderr)
        self.assertIn("reconcile", reconciled.stdout + reconciled.stderr)

        abandoned = _run_orch(
            self.assets,
            "item",
            str(self.plan),
            "a",
            "--dispatch",
            "step-1",
            "--abandon-dispatch",
            "--assets",
            str(self.assets),
        )
        self.assertEqual(abandoned.returncode, 0, abandoned.stdout + abandoned.stderr)
        self.assertIn("dispatch retired", abandoned.stdout)

    def test_by_ref_rejects_incompatible_mode_flags(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | #42 | no | | | |",
        ])
        before = self.plan.read_bytes()
        for extra, expected_msg in (
            (["--apply"], "mode flags"),
            (["--skip", "a"], "mode flags"),
            (["--only", "a"], "mode flags"),
            (["--abandon-dispatch"], "--abandon-dispatch"),
            (["--receipt", "r1"], "mode flags"),
            (["--event-file="], "mode flags"),
            (["--snapshot="], "mode flags"),
        ):
            with self.subTest(extra=extra):
                res = _run_orch(
                    self.assets,
                    "item",
                    str(self.plan),
                    "--by-ref",
                    "#42",
                    *extra,
                    "--assets",
                    str(self.assets),
                )
                self.assertNotEqual(res.returncode, 0)
                self.assertIn(expected_msg, res.stdout + res.stderr)
                self.assertEqual(self.plan.read_bytes(), before)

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

    def test_by_ref_cross_repo_short_ref_does_not_close_or_retire_local_reservation(self) -> None:
        self.plan.write_text(
            "\n".join([
                "# Scoped plan",
                "",
                "## Current state",
                "Repo: acme/alpha",
                "| ID | Item | State | PR / issue | Needs owner | After | Note | Updated |",
                "| --- | --- | --- | --- | --- | --- | --- | --- |",
                "| local-row | Local work | pending | #42 | no | | | |",
                "",
            ]),
            encoding="utf-8",
        )
        dispatch = _run_orch(
            self.assets, "item", str(self.plan), "local-row", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertEqual(dispatch.returncode, 0, dispatch.stdout + dispatch.stderr)
        receipts_path = Path(str(self.plan).removesuffix(".md") + ".dispatch.json")
        if not receipts_path.exists():
            receipts_path = Path(str(self.plan) + ".dispatch.json")
        receipts_before = receipts_path.read_text(encoding="utf-8") if receipts_path.exists() else None
        plan_before = self.plan.read_text(encoding="utf-8")

        wrong_repo = _run_orch(
            self.assets,
            "item",
            str(self.plan),
            "--by-ref",
            "other/beta#42",
            "--state",
            "done",
            "--json",
            "--assets",
            str(self.assets),
        )
        self.assertNotEqual(wrong_repo.returncode, 0)
        self.assertEqual(self.plan.read_text(encoding="utf-8"), plan_before)
        if receipts_before is not None:
            self.assertEqual(receipts_path.read_text(encoding="utf-8"), receipts_before)
            self.assertNotIn("retired", receipts_path.read_text(encoding="utf-8"))

        right_repo = _run_orch(
            self.assets,
            "item",
            str(self.plan),
            "--by-ref",
            "acme/alpha#42",
            "--state",
            "done",
            "--json",
            "--assets",
            str(self.assets),
        )
        self.assertEqual(right_repo.returncode, 0, right_repo.stdout + right_repo.stderr)
        self.assertIn("| local-row | Local work | done |", self.plan.read_text(encoding="utf-8"))

        unscoped = self.plans / "unscoped.md"
        _write_plan(unscoped, [
            "| bare-row | Bare work | pending | #42 | no | | | |",
        ])
        unscoped_wrong = _run_orch(
            self.assets,
            "item",
            str(unscoped),
            "--by-ref",
            "other/beta#42",
            "--state",
            "done",
            "--json",
            "--assets",
            str(self.assets),
        )
        self.assertNotEqual(unscoped_wrong.returncode, 0)
        self.assertIn("| bare-row | Bare work | pending |", unscoped.read_text(encoding="utf-8"))

        default_repo_assets = self.dir / "assets_default_repo.yaml"
        default_repo_assets.write_text(
            ASSETS_EXAMPLE.read_text(encoding="utf-8").replace(
                "    default_repo: null",
                "    default_repo: other/beta",
                1,
            ),
            encoding="utf-8",
        )
        board_fallback_plan = self.plans / "board_fallback.md"
        _write_plan(board_fallback_plan, [
            "| local-row | Local work | pending | #42 | no | | | |",
        ])
        fb_dispatch = _run_orch(
            default_repo_assets,
            "item",
            str(board_fallback_plan),
            "local-row",
            "--dispatch",
            "step-1",
            "--assets",
            str(default_repo_assets),
        )
        self.assertEqual(fb_dispatch.returncode, 0, fb_dispatch.stdout + fb_dispatch.stderr)
        fb_receipts = Path(str(board_fallback_plan).removesuffix(".md") + ".dispatch.json")
        if not fb_receipts.exists():
            fb_receipts = Path(str(board_fallback_plan) + ".dispatch.json")
        fb_receipts_before = fb_receipts.read_text(encoding="utf-8") if fb_receipts.exists() else None
        fb_plan_before = board_fallback_plan.read_text(encoding="utf-8")

        fb_wrong = _run_orch(
            default_repo_assets,
            "item",
            str(board_fallback_plan),
            "--by-ref",
            "other/beta#42",
            "--state",
            "done",
            "--json",
            "--assets",
            str(default_repo_assets),
        )
        self.assertNotEqual(fb_wrong.returncode, 0)
        self.assertEqual(board_fallback_plan.read_text(encoding="utf-8"), fb_plan_before)
        self.assertIn("| local-row | Local work | pending |", board_fallback_plan.read_text(encoding="utf-8"))
        if fb_receipts_before is not None:
            self.assertEqual(fb_receipts.read_text(encoding="utf-8"), fb_receipts_before)
            self.assertNotIn("retired", fb_receipts.read_text(encoding="utf-8"))

    def test_spaced_qualified_ref_and_distinct_repo_overlap(self) -> None:
        self.plan.write_text(
            "\n".join([
                "# Scoped spaced ref plan",
                "",
                "## Current state",
                "Repo: other/beta",
                "| ID | Item | State | PR / issue | Needs owner | After | Note | Updated |",
                "| --- | --- | --- | --- | --- | --- | --- | --- |",
                "| local-row | Local work | pending | acme/alpha #42 | no | | | |",
                "",
            ]),
            encoding="utf-8",
        )
        dispatch = _run_orch(
            self.assets, "item", str(self.plan), "local-row", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertEqual(dispatch.returncode, 0, dispatch.stdout + dispatch.stderr)
        receipts_path = Path(str(self.plan) + ".dispatch.json")
        receipts_before = receipts_path.read_text(encoding="utf-8")
        plan_before = self.plan.read_text(encoding="utf-8")

        wrong = _run_orch(
            self.assets, "item", str(self.plan), "--by-ref", "other/beta#42", "--state", "done", "--json", "--assets", str(self.assets),
        )
        self.assertNotEqual(wrong.returncode, 0)
        self.assertEqual(self.plan.read_text(encoding="utf-8"), plan_before)
        self.assertEqual(receipts_path.read_text(encoding="utf-8"), receipts_before)

        right = _run_orch(
            self.assets, "item", str(self.plan), "--by-ref", "acme/alpha#42", "--json", "--assets", str(self.assets),
        )
        self.assertEqual(right.returncode, 0, right.stdout + right.stderr)
        self.assertEqual([m["id"] for m in json.loads(right.stdout)["data"]["matches"]], ["local-row"])

        distinct = self.plans / "distinct_overlap.md"
        distinct.write_text(
            "\n".join([
                "# Distinct overlap plan",
                "",
                "## Current state",
                "Repo: acme/alpha",
                "| ID | Item | State | PR / issue | Needs owner | After | Note | Updated |",
                "| --- | --- | --- | --- | --- | --- | --- | --- |",
                "| local-row | Local work | pending | #42 | no | | | |",
                "| other-row | Other work | pending | other/beta#42 | no | | | |",
                "",
            ]),
            encoding="utf-8",
        )
        _write_assets(self.assets, overlap="hold")
        allowed = _run_orch(
            self.assets, "item", str(distinct), "local-row", "--dispatch", "step-1", "--assets", str(self.assets),
        )
        self.assertEqual(allowed.returncode, 0, allowed.stdout + allowed.stderr)
        self.assertNotIn("overlap (", allowed.stdout + allowed.stderr)

    def test_partial_prefix_and_range_refs_do_not_match_short_number(self) -> None:
        for idx, literal in enumerate((
            "acme/alpha#42draft",
            "acme/alpha#42único",
            "acme/alpha#42\u1ab0",
            "acme/alpha#42\u093e",
            "acme/alpha#42\u1acf",
            "github.com/acme/alpha#42\u1acf",
            "acme/alpha#42-foo",
            "acme/alpha#42-#45",
            "acme/alpha#42–#45",
        )):
            with self.subTest(literal=literal):
                plan = self.plans / f"prefix_{idx}.md"
                plan.write_text(
                    "\n".join([
                        "# Prefix plan",
                        "",
                        "## Current state",
                        "Repo: acme/alpha",
                        "| ID | Item | State | PR / issue | Needs owner | After | Note | Updated |",
                        "| --- | --- | --- | --- | --- | --- | --- | --- |",
                        f"| prefix-row | Prefix work | pending | {literal} | no | | | |",
                        "",
                    ]),
                    encoding="utf-8",
                )
                dispatch = _run_orch(
                    self.assets, "item", str(plan), "prefix-row", "--dispatch", "step-1", "--assets", str(self.assets),
                )
                self.assertEqual(dispatch.returncode, 0, dispatch.stdout + dispatch.stderr)
                receipts_path = Path(str(plan) + ".dispatch.json")
                receipts_before = receipts_path.read_text(encoding="utf-8")
                plan_before = plan.read_text(encoding="utf-8")

                wrong = _run_orch(
                    self.assets,
                    "item",
                    str(plan),
                    "--by-ref",
                    "acme/alpha#42",
                    "--state",
                    "done",
                    "--json",
                    "--assets",
                    str(self.assets),
                )
                self.assertNotEqual(wrong.returncode, 0)
                self.assertEqual(plan.read_text(encoding="utf-8"), plan_before)
                self.assertEqual(receipts_path.read_text(encoding="utf-8"), receipts_before)

        for idx, cell in enumerate((
            "acme/alpha #42 - 2026",
            "acme/alpha #42 — 2026",
            "github.com/acme/alpha#42 - 2026",
            "(acme/alpha#42 - 2026)",
            "acme/alpha #42 - #45",
        )):
            with self.subTest(cell=cell):
                plan = self.plans / f"spaced_ok_{idx}.md"
                plan.write_text(
                    "\n".join([
                        "# Spaced OK plan",
                        "",
                        "## Current state",
                        "Repo: other/beta",
                        "| ID | Item | State | PR / issue | Needs owner | After | Note | Updated |",
                        "| --- | --- | --- | --- | --- | --- | --- | --- |",
                        f"| local-row | Local work | pending | {cell} | no | | | |",
                        "",
                    ]),
                    encoding="utf-8",
                )
                res_ok = _run_orch(
                    self.assets, "item", str(plan), "--by-ref", "acme/alpha#42", "--json", "--assets", str(self.assets),
                )
                self.assertEqual(res_ok.returncode, 0, res_ok.stdout + res_ok.stderr)
                self.assertEqual([m["id"] for m in json.loads(res_ok.stdout)["data"]["matches"]], ["local-row"])
                res_wrong = _run_orch(
                    self.assets, "item", str(plan), "--by-ref", "other/beta#42", "--json", "--assets", str(self.assets),
                )
                self.assertEqual(res_wrong.returncode, 0, res_wrong.stdout + res_wrong.stderr)
                self.assertEqual(json.loads(res_wrong.stdout)["data"]["matches"], [])

    def test_by_ref_relayed_from_matches_id_path_and_skips_noop_rewrite(self) -> None:
        plan_by_id = self.plans / "by_id.md"
        plan_by_ref = self.plans / "by_ref.md"
        rows = [
            "| a | First | pending | #42 | no | | | |",
        ]
        _write_plan(plan_by_id, rows)
        _write_plan(plan_by_ref, rows)

        res_id = _run_orch(
            self.assets,
            "item",
            str(plan_by_id),
            "a",
            "--from",
            "child-thread-123",
            "--state",
            "in progress",
            "--assets",
            str(self.assets),
        )
        res_ref = _run_orch(
            self.assets,
            "item",
            str(plan_by_ref),
            "--by-ref",
            "#42",
            "--from",
            "child-thread-123",
            "--state",
            "in progress",
            "--now",
            "2026-12-20T12:00:00+00:00",
            "--assets",
            str(self.assets),
        )
        self.assertEqual(res_id.returncode, 0, res_id.stdout + res_id.stderr)
        self.assertEqual(res_ref.returncode, 0, res_ref.stdout + res_ref.stderr)
        action_id = [line.replace("by_id.md", "PLAN.md") for line in res_id.stdout.splitlines() if line.startswith("action:")]
        action_ref = [line.replace("by_ref.md", "PLAN.md") for line in res_ref.stdout.splitlines() if line.startswith("action:")]
        self.assertEqual(action_ref, action_id)
        self.assertTrue(action_ref and action_ref[-1].endswith("then report"), action_ref)

        before_bytes = plan_by_ref.read_bytes()
        before_ino = os.stat(plan_by_ref).st_ino
        noop_ref = _run_orch(
            self.assets,
            "item",
            str(plan_by_ref),
            "--by-ref",
            "#42",
            "--from",
            "child-thread-123",
            "--state",
            "in progress",
            "--now",
            "2026-12-20T12:05:00+00:00",
            "--assets",
            str(self.assets),
        )
        self.assertEqual(noop_ref.returncode, 0, noop_ref.stdout + noop_ref.stderr)
        self.assertEqual(os.stat(plan_by_ref).st_ino, before_ino)
        self.assertEqual(plan_by_ref.read_bytes(), before_bytes)
        self.assertNotIn("2026-12-20T12:05:00", plan_by_ref.read_text(encoding="utf-8"))
        self.assertNotIn("then report", noop_ref.stdout)

    def test_by_ref_relayed_from_without_changes_reports_same_as_id(self) -> None:
        self.assets.write_text(
            self.assets.read_text(encoding="utf-8").replace(
                "    report_progress: on-state-change",
                "    report_progress: always",
                1,
            ),
            encoding="utf-8",
        )
        plan_by_id = self.plans / "by_id_empty.md"
        plan_by_ref = self.plans / "by_ref_empty.md"
        rows = [
            "| a | First | pending | #42 | no | | | |",
        ]
        _write_plan(plan_by_id, rows)
        _write_plan(plan_by_ref, rows)

        res_id = _run_orch(
            self.assets,
            "item",
            str(plan_by_id),
            "a",
            "--from",
            "child-thread-123",
            "--assets",
            str(self.assets),
        )
        res_ref = _run_orch(
            self.assets,
            "item",
            str(plan_by_ref),
            "--by-ref",
            "#42",
            "--from",
            "child-thread-123",
            "--assets",
            str(self.assets),
        )
        self.assertEqual(res_id.returncode, 0, res_id.stdout + res_id.stderr)
        self.assertEqual(res_ref.returncode, 0, res_ref.stdout + res_ref.stderr)
        action_id = [line.replace("by_id_empty.md", "PLAN.md") for line in res_id.stdout.splitlines() if line.startswith("action:")]
        action_ref = [line.replace("by_ref_empty.md", "PLAN.md") for line in res_ref.stdout.splitlines() if line.startswith("action:")]
        self.assertEqual(action_ref, action_id)
        self.assertTrue(action_ref and "report" in action_ref[-1], action_ref)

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

        res_md = _run_orch(
            self.assets,
            "item",
            str(self.plan),
            "--by-ref",
            "[#42](https://github.com/org/repo/pull/42)",
            "--json",
            "--assets",
            str(self.assets),
        )
        self.assertEqual(res_md.returncode, 0, res_md.stderr + res_md.stdout)
        data_md = json.loads(res_md.stdout).get("data", {})
        self.assertEqual(data_md["normalized"], "org/repo#42")
        self.assertEqual([m["id"] for m in data_md["matches"]], ["linked", "plain"])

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


if __name__ == "__main__":
    unittest.main()
