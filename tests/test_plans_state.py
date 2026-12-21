"""Tests for #492 slice 1 scoped by-ref lookup and atomic update."""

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


def _write_plan(path: Path, rows: list[str], *, repo: str | None = None) -> None:
    header = ["# Sample plan", "", "## Current state"]
    if repo:
        header.append(f"Repo: {repo}")
    content = "\n".join([
        *header,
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


class PlansByRefSlice1Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory(prefix="orch-plans-slice1-")
        self.dir = Path(self.tmp.name)
        self.assets = self.dir / "assets.yaml"
        self.assets.write_text(ASSETS_EXAMPLE.read_text(encoding="utf-8"), encoding="utf-8")
        self.plans = self.dir / "plans"
        self.plans.mkdir()
        self.plan = self.plans / "sample.md"

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def test_lookup_variants_and_markdown_links(self) -> None:
        _write_plan(self.plan, [
            "| item-a | Bare | pending | #492 | no | | | |",
            "| item-b | Qualified | in progress | org/repo#492 | no | | | |",
            "| item-c | URL | pending | https://github.com/other/repo/pull/492 | no | | | |",
            "| item-d | Link | pending | [#492](https://github.com/org/repo/pull/492) | no | | | |",
            "| item-e | PR style | done | PR-606, #700 | no | | | |",
        ])
        for ref, expected in (
            ("#492", ["item-a", "item-b", "item-c", "item-d"]),
            ("PR-492", ["item-a", "item-b", "item-c", "item-d"]),
            ("org/repo#492", ["item-b", "item-d"]),
            ("[#492](https://github.com/org/repo/pull/492)", ["item-b", "item-d"]),
            ("https://github.com/other/repo/issues/492", ["item-c"]),
            ("#606", ["item-e"]),
            ("ITEM-B", ["item-b"]),
            ("#999", []),
        ):
            with self.subTest(ref=ref):
                res = _run_orch(self.assets, "item", str(self.plan), "--by-ref", ref, "--json", "--assets", str(self.assets))
                self.assertEqual(res.returncode, 0, res.stderr + res.stdout)
                self.assertEqual([m["id"] for m in json.loads(res.stdout)["data"]["matches"]], expected)

    def test_valid_spaced_tab_and_punctuation_boundaries(self) -> None:
        for idx, cell in enumerate((
            "acme/alpha #42\t- 2026",
            "acme/alpha #42 - 2026",
            "github.com/acme/alpha#42 - 2026",
            "github.com/acme/alpha #42 - 2026",
            "github.com/acme/alpha #42\t- 2026",
            "(acme/alpha#42 - 2026)",
            "acme/alpha #42 - #45",
            "acme/alpha#42, acme/alpha#43",
            "(acme/alpha#42)",
            "acme/alpha#42.",
        )):
            with self.subTest(cell=cell):
                plan = self.plans / f"ok_{idx}.md"
                _write_plan(plan, [f"| local-row | Work | pending | {cell} | no | | | |"], repo="other/beta")
                ok = _run_orch(self.assets, "item", str(plan), "--by-ref", "acme/alpha#42", "--json", "--assets", str(self.assets))
                self.assertEqual(ok.returncode, 0, ok.stdout + ok.stderr)
                self.assertEqual([m["id"] for m in json.loads(ok.stdout)["data"]["matches"]], ["local-row"])
                wrong = _run_orch(self.assets, "item", str(plan), "--by-ref", "other/beta#42", "--json", "--assets", str(self.assets))
                self.assertEqual(wrong.returncode, 0, wrong.stdout + wrong.stderr)
                self.assertEqual(json.loads(wrong.stdout)["data"]["matches"], [])

    def test_tab_qualified_ref_preserves_reservation_on_wrong_repo(self) -> None:
        for idx, cell in enumerate(("acme/alpha #42\t- 2026", "github.com/acme/alpha #42\t- 2026", "github.com/acme/alpha #42 - 2026")):
            with self.subTest(cell=cell):
                plan = self.plans / f"tab_{idx}.md"
                _write_plan(plan, [f"| local-row | Work | pending | {cell} | no | | | |"], repo="other/beta")
                disp = _run_orch(self.assets, "item", str(plan), "local-row", "--dispatch", "step-1", "--assets", str(self.assets))
                self.assertEqual(disp.returncode, 0, disp.stdout + disp.stderr)
                receipts = Path(f"{plan}.dispatch.json")
                r_before, p_before = receipts.read_text(encoding="utf-8"), plan.read_text(encoding="utf-8")
                bad = _run_orch(self.assets, "item", str(plan), "--by-ref", "other/beta#42", "--state", "done", "--json", "--assets", str(self.assets))
                self.assertNotEqual(bad.returncode, 0)
                self.assertEqual(plan.read_text(encoding="utf-8"), p_before)
                self.assertEqual(receipts.read_text(encoding="utf-8"), r_before)

    def test_rejected_prefix_unicode_and_range_suffixes(self) -> None:
        for idx, literal in enumerate((
            "acme/alpha#42draft",
            "acme/alpha#42único",
            "acme/alpha#42\u1acf",
            "acme/alpha#42\u1ab0",
            "acme/alpha#42\u093e",
            "acme/alpha#42u\u0301nico",
            "acme/alpha#42-foo",
            "acme/alpha#42-#45",
            "acme/alpha#42–#45",
        )):
            with self.subTest(literal=literal):
                plan = self.plans / f"bad_{idx}.md"
                _write_plan(plan, [f"| p | Work | pending | {literal} | no | | | |"], repo="acme/alpha")
                disp = _run_orch(self.assets, "item", str(plan), "p", "--dispatch", "step-1", "--assets", str(self.assets))
                self.assertEqual(disp.returncode, 0, disp.stdout + disp.stderr)
                receipts = Path(f"{plan}.dispatch.json")
                r_before, p_before = receipts.read_text(encoding="utf-8"), plan.read_text(encoding="utf-8")
                bad = _run_orch(self.assets, "item", str(plan), "--by-ref", "acme/alpha#42", "--state", "done", "--json", "--assets", str(self.assets))
                self.assertNotEqual(bad.returncode, 0)
                self.assertEqual(plan.read_text(encoding="utf-8"), p_before)
                self.assertEqual(receipts.read_text(encoding="utf-8"), r_before)
                bare = _run_orch(self.assets, "item", str(plan), "--by-ref", "#42", "--json", "--assets", str(self.assets))
                self.assertEqual(bare.returncode, 0, bare.stdout + bare.stderr)
                self.assertEqual(json.loads(bare.stdout)["data"]["matches"], [])

    def test_repo_scoping_and_no_default_repo_fallback(self) -> None:
        _write_plan(self.plan, ["| local-row | Local | pending | #42 | no | | | |"], repo="acme/alpha")
        disp = _run_orch(self.assets, "item", str(self.plan), "local-row", "--dispatch", "step-1", "--assets", str(self.assets))
        self.assertEqual(disp.returncode, 0, disp.stdout + disp.stderr)
        receipts = Path(f"{self.plan}.dispatch.json")
        r_before, p_before = receipts.read_text(encoding="utf-8"), self.plan.read_text(encoding="utf-8")
        wrong = _run_orch(self.assets, "item", str(self.plan), "--by-ref", "other/beta#42", "--state", "done", "--json", "--assets", str(self.assets))
        self.assertNotEqual(wrong.returncode, 0)
        self.assertEqual(self.plan.read_text(encoding="utf-8"), p_before)
        self.assertEqual(receipts.read_text(encoding="utf-8"), r_before)
        right = _run_orch(self.assets, "item", str(self.plan), "--by-ref", "acme/alpha#42", "--state", "done", "--json", "--assets", str(self.assets))
        self.assertEqual(right.returncode, 0, right.stdout + right.stderr)
        self.assertIn("| local-row | Local | done |", self.plan.read_text(encoding="utf-8"))

        fb_assets = self.dir / "assets_fb.yaml"
        fb_assets.write_text(ASSETS_EXAMPLE.read_text(encoding="utf-8").replace("    default_repo: null", "    default_repo: other/beta", 1), encoding="utf-8")
        unscoped = self.plans / "unscoped.md"
        _write_plan(unscoped, ["| local-row | Local | pending | #42 | no | | | |"])
        fb_wrong = _run_orch(fb_assets, "item", str(unscoped), "--by-ref", "other/beta#42", "--state", "done", "--json", "--assets", str(fb_assets))
        self.assertNotEqual(fb_wrong.returncode, 0)
        self.assertIn("| local-row | Local | pending |", unscoped.read_text(encoding="utf-8"))

    def test_atomic_multi_missing_markers_and_incompatible_flags(self) -> None:
        _write_plan(self.plan, [
            "| a | First | pending | org/repo#42 | no | | | |",
            "| b | Second | pending | other/repo#42 | no | | | |",
        ])
        multi = _run_orch(self.assets, "item", str(self.plan), "--by-ref", "#42", "--state", "done", "--assets", str(self.assets))
        self.assertNotEqual(multi.returncode, 0)
        self.assertIn("a, b", multi.stdout + multi.stderr)
        missing = _run_orch(self.assets, "item", str(self.plan), "--by-ref", "#999", "--state", "done", "--assets", str(self.assets))
        self.assertNotEqual(missing.returncode, 0)

        before = self.plan.read_bytes()
        for extra in (
            ["--apply"], ["--skip", "a"], ["--only", "a"], ["--receipt", "r1"],
            ["--event-file="], ["--snapshot="], ["--abandon-dispatch"],
            ["--catalog", "missing.yaml"], ["--role", "reviewer"],
            ["--complexity", "standard"], ["--risk", "low"],
        ):
            with self.subTest(extra=extra):
                res = _run_orch(self.assets, "item", str(self.plan), "--by-ref", "org/repo#42", *extra, "--assets", str(self.assets))
                self.assertNotEqual(res.returncode, 0)
                self.assertNotIn("TypeError", res.stdout + res.stderr)
                self.assertEqual(self.plan.read_bytes(), before)

        for mode_cmd in ("ready", "sync", "handoff", "lifecycle"):
            with self.subTest(mode_cmd=mode_cmd):
                res = _run_orch(self.assets, "item", mode_cmd, "--by-ref", "#42", "--assets", str(self.assets))
                self.assertNotEqual(res.returncode, 0)
                self.assertNotIn("TypeError", res.stdout + res.stderr)

        empty_pos = _run_orch(self.assets, "item", str(self.plan), "", "--by-ref", "org/repo#42", "--assets", str(self.assets))
        self.assertNotEqual(empty_pos.returncode, 0)
        self.assertNotIn("TypeError", empty_pos.stdout + empty_pos.stderr)
        self.assertEqual(self.plan.read_bytes(), before)

        self.plan.write_text("# Plan\n\n## Current state\n<!-- orch:items:start -->\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| a | First | pending | #10 | no |\n<!-- orch:items:broken -->\n", encoding="utf-8")
        bad_marker = _run_orch(self.assets, "item", str(self.plan), "--by-ref", "#10", "--json", "--assets", str(self.assets))
        self.assertNotEqual(bad_marker.returncode, 0)
        self.assertIn("malformed orch:items marker", bad_marker.stdout + bad_marker.stderr)

    def test_from_parity_and_noop_inode_preservation(self) -> None:
        self.assets.write_text(self.assets.read_text(encoding="utf-8").replace("    report_progress: on-state-change", "    report_progress: always", 1), encoding="utf-8")
        p_id, p_ref = self.plans / "by_id.md", self.plans / "by_ref.md"
        _write_plan(p_id, ["| a | First | pending | #42 | no | | | |"])
        _write_plan(p_ref, ["| a | First | pending | #42 | no | | | |"])
        r_id = _run_orch(self.assets, "item", str(p_id), "a", "--from", "child-1", "--state", "in progress", "--now", "2026-12-20T12:00:00+00:00", "--assets", str(self.assets))
        r_ref = _run_orch(self.assets, "item", str(p_ref), "--by-ref", "#42", "--from", "child-1", "--state", "in progress", "--now", "2026-12-20T12:00:00+00:00", "--assets", str(self.assets))
        self.assertEqual(r_id.returncode, 0, r_id.stdout + r_id.stderr)
        self.assertEqual(r_ref.returncode, 0, r_ref.stdout + r_ref.stderr)
        self.assertEqual(
            [l.replace("by_ref.md", "P.md") for l in r_ref.stdout.splitlines() if l.startswith("action:")],
            [l.replace("by_id.md", "P.md") for l in r_id.stdout.splitlines() if l.startswith("action:")],
        )
        before_bytes, before_ino = p_ref.read_bytes(), os.stat(p_ref).st_ino
        noop = _run_orch(self.assets, "item", str(p_ref), "--by-ref", "#42", "--from", "child-1", "--state", "in progress", "--now", "2026-12-20T12:05:00+00:00", "--assets", str(self.assets))
        self.assertEqual(noop.returncode, 0, noop.stdout + noop.stderr)
        self.assertEqual(os.stat(p_ref).st_ino, before_ino)
        self.assertEqual(p_ref.read_bytes(), before_bytes)
        empty = _run_orch(self.assets, "item", str(p_ref), "--by-ref", "#42", "--from", "child-1", "--assets", str(self.assets))
        self.assertEqual(empty.returncode, 0, empty.stdout + empty.stderr)
        self.assertIn("report", empty.stdout)


if __name__ == "__main__":
    unittest.main()
