"""Tests for #492 slice 1 scoped by-ref lookup and atomic update."""

import importlib.util
import json
import os
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from tests._isolation import isolate_module, run_cli  # noqa: E402

setUpModule = isolate_module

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
    return run_cli(
        str(ORCH), *args,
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
            "https://github.com/acme/alpha #42\t- 2026",
            "www.github.com/acme/alpha #42 - 2026",
            "https://www.github.com/acme/alpha #42",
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
        for idx, cell in enumerate((
            "acme/alpha #42\t- 2026",
            "github.com/acme/alpha #42\t- 2026",
            "github.com/acme/alpha #42 - 2026",
            "https://github.com/acme/alpha #42\t- 2026",
            "www.github.com/acme/alpha #42 - 2026",
            "https://www.github.com/acme/alpha #42",
            "https://gitlab.example/acme/alpha #42",
        )):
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

        two = self.plans / "two_tables.md"
        two.write_text(
            "# Plan\n\n## Current state\n"
            "| ID | Item | State | PR / issue | Needs owner |\n"
            "| --- | --- | --- | --- | --- |\n"
            "| a | First | pending | #42 | no |\n\n"
            "| ID | Item | State | PR / issue | Needs owner |\n"
            "| --- | --- | --- | --- | --- |\n"
            "| b | Second | pending | #42 | no |\n",
            encoding="utf-8",
        )
        disp_a = _run_orch(self.assets, "item", str(two), "a", "--dispatch", "step-1", "--assets", str(self.assets))
        self.assertEqual(disp_a.returncode, 0, disp_a.stdout + disp_a.stderr)
        receipts = Path(f"{two}.dispatch.json")
        r_before, p_before = receipts.read_text(encoding="utf-8"), two.read_text(encoding="utf-8")
        two_lookup = _run_orch(self.assets, "item", str(two), "--by-ref", "#42", "--json", "--assets", str(self.assets))
        self.assertNotEqual(two_lookup.returncode, 0)
        self.assertIn("multiple Items tables", two_lookup.stdout + two_lookup.stderr)
        two_update = _run_orch(self.assets, "item", str(two), "--by-ref", "#42", "--state", "done", "--json", "--assets", str(self.assets))
        self.assertNotEqual(two_update.returncode, 0)
        self.assertIn("multiple Items tables", two_update.stdout + two_update.stderr)
        self.assertEqual(two.read_text(encoding="utf-8"), p_before)
        self.assertEqual(receipts.read_text(encoding="utf-8"), r_before)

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

    # The scan-growth check compares the CPU time of an input with that of 1/SCAN_STEP of it. A linear scan costs about
    # SCAN_STEP times as much (10x to 24x measured on cores pinned under 2x oversubscription), a quadratic scan that
    # rescans the prefix per candidate 53x to 200x. The limit is the geometric middle of the two ranges.
    SCAN_STEP = 16
    SCAN_RATIO_LIMIT = 36
    SCAN_MIN_CPU = 0.02
    # Catches a constant-factor slowdown; the ratio check catches growth. Loaded runners have needed just over 1 s.
    SCAN_CAP_CPU = 1.5  # timeout-contract: cap measured CPU use of the plan ref scan

    @staticmethod
    def _scan_cpu(qmod, sample):
        """Best CPU time of 3 scans of `sample` (fewer once one is over twice the cap) and the matched IDs."""
        best = None
        for _ in range(3):
            t0 = time.process_time()
            got = [r["id"] for r in qmod.lookup_items_by_ref([{"id": "a", "ref": sample}], "acme/alpha#42", default_repo="other/beta")]
            elapsed = time.process_time() - t0
            best = elapsed if best is None else min(best, elapsed)
            if best > 2 * PlansByRefSlice1Tests.SCAN_CAP_CPU:
                break
        return best, got

    def test_non_github_urls_ports_and_spoofed_hosts_never_coerce_or_fallback(self) -> None:
        spec = importlib.util.spec_from_file_location("orch_plan_queries_test", ROOT / "skills" / "agent-orchestration" / "scripts" / "orch_plan_queries.py")
        assert spec and spec.loader
        qmod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(qmod)

        for cell in (
            "https://gitlab.example/acme/alpha/issues/42",
            "[#42](https://gitlab.example/acme/alpha/issues/42)",
            "https://github.com.evil.example/acme/alpha/issues/42",
            "https://evil.example/github.com/acme/alpha/issues/42",
            "https://gitlab.example:8443/acme/alpha #42",
            "https://gitlab/acme/alpha #42",
            "https://github.com.evil.example/acme/alpha #42",
            "https://gitlab.example/acme/alpha?labels[]=bug #42",
            "https://gitlab.example/acme/alpha?labels=bug,urgent #42",
            "https://gitlab.example/acme/alpha?labels[]=bug\t#42",
            "https://gitlab.example/acme/alpha?labels[] #42",
            "https://gitlab.example/acme/alpha?project=acme/alpha#42",
            "https://gitlab.example/acme/alpha?project=acme/alpha #42",
            "https://gitlab.example/acme/alpha?next=https://github.com/acme/alpha/issues/42",
            "[#42](https://gitlab.example/acme/alpha?project=acme/alpha#42)",
            "[#42](https://gitlab.example/acme/alpha?next=https://github.com/acme/alpha/issues/42)",
            "[#42](https://gitlab.example/acme/alpha?q=(1)&next=https://github.com/acme/alpha/issues/42)",
            '[acme/alpha#42](https://gitlab/team/app "Bug")',
            "[#42](https://gitlab.example/acme/alpha?project=acme/alpha #42)",
            "[issue](https://github.com/acme/alpha/issues/42",
            "[acme/alpha#42]()",
            '[acme/alpha#42](<> "Bug")',
            "[acme/alpha#42][external]",
            "[acme/alpha#42][]",
            "[acme/alpha#42]",
            "[bug\\] acme/alpha#42]",
            "[nested [a] acme/alpha#42]",
            "[issue]",
            "[fix `]` acme/alpha#42](https://gitlab/team/app)",
            "[fix ``]` `` acme/alpha#42](https://gitlab/team/app)",
            "[fix ` acme/alpha#42](https://gitlab/team/app)",
            "`foo [` [bar `]` acme/alpha#42](https://gitlab/team/app)",
            '[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app)',
            '[docs](https://example.org "use ``") [fix ``]` `` acme/alpha#42](https://gitlab/team/app)',
            '[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app) [ok](https://github.com/acme/alpha/issues/77)',
            '[unclosed [docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app)',
            '[outer [inner](https://example.org "use `") `]` acme/alpha#42](https://gitlab/team/app)',
            "[fix acme/alpha#42 [docs](https://x.com/docs](https://gitlab/team/app)",
            "[fix acme/alpha#42 [a](https://x.com/ b](https://gitlab/z)",
            '[fix acme/alpha#42 [a](https://x.com/ "b](https://gitlab/z)',
            "[fix acme/alpha#42 [a](<https://x.com b](https://gitlab/z)",
            "[fix acme/alpha#42 [a](https://x.com/(b](https://gitlab/z)",
            "[fix acme/alpha#42 [a](https://x.com/ b](https://gitlab/z) (c) d)",
            '[x](https://gitlab/q "a") [fix acme/alpha#42 [i](https://x.com/ q](https://gitlab/z)',
            "[link](https://github.com/acme/alpha/issues/42,)",
            "[link](https://github.com/acme/alpha/issues/42/..)",
            "https://github.com/acme/alpha/issues/42/%2e%2e/43",
            "https://github.com/acme/alpha/issues/42/..",
            "https://github.com/x/%2e%2e/acme/alpha/issues/42",
            "https://%67ithub.com/acme/alpha/issues/42",
            "[link](https://github.com/acme/alpha/issues/42/%2e%2e/43)",
        ):
            for q in ("acme/alpha#42", "other/beta#42"):
                self.assertEqual(qmod.lookup_items_by_ref([{"id": "a", "ref": cell}], q, default_repo="other/beta"), [], (cell, q))
        self.assertEqual(qmod.lookup_items_by_ref([{"id": "a", "ref": "https://github.com/acme/alpha/issues/42/%2e%2e/43"}], "acme/alpha#43", default_repo="other/beta"), [])

        gh_rows = [{"id": "a", "ref": "[#42](https://github.com/acme/alpha/issues/42)"}]
        for bad_q in (
            "https://gitlab.example/acme/alpha/issues/42",
            "[link](https://github.com/acme/alpha/issues/42,)",
            "[link](https://github.com/acme/alpha/issues/42/..)",
            "https://github.com/acme/alpha/issues/42/..",
            "https://github.com/acme/alpha/issues/42/%2e%2e/43",
            "https://%67ithub.com/acme/alpha/issues/42",
        ):
            self.assertEqual(qmod.lookup_items_by_ref(gh_rows, bad_q, default_repo="other/beta"), [], bad_q)

        for cell in (
            "https://github.com/acme/alpha/issues/42",
            "https://github.com/acme/alpha/issues/42,",
            "[#42](https://www.github.com/acme/alpha/pull/42)",
            '[issue](https://github.com/acme/alpha/issues/42 "Title")',
            '[issue](https://github.com/acme/alpha/issues/42 "a)b")',
            "github.com/acme/alpha/issues/42?q=1#issuecomment-1",
            "[WIP] acme/alpha#42",
            "[fix `]` issue](https://github.com/acme/alpha/issues/42)",
            '[docs](https://example.org "use `") [fix `]` issue](https://github.com/acme/alpha/issues/42)',
            "`[a` acme/alpha#42",
        ):
            self.assertEqual([r["id"] for r in qmod.lookup_items_by_ref([{"id": "a", "ref": cell}], "acme/alpha#42", default_repo="other/beta")], ["a"], cell)
        self.assertEqual(
            [r["id"] for r in qmod.lookup_items_by_ref(
                [{"id": "a", "ref": '[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app) [ok](https://github.com/acme/alpha/issues/77)'}],
                "acme/alpha#77",
                default_repo="other/beta",
            )],
            ["a"],
        )
        self.assertEqual([r["id"] for r in qmod.lookup_items_by_ref(gh_rows, "[fix `]` issue](https://github.com/acme/alpha/issues/42)", default_repo="other/beta")], ["a"])

        for cell, extra_ref in (
            ("acme/alpha other/beta#15 #42", ("other/beta#15", "other/beta#15")),
            ("acme/alpha [x] #42", None),
            ("acme/alpha [link](https://github.com/other/beta/issues/15) #42", ("other/beta#15", "https://github.com/other/beta/issues/15")),
        ):
            self.assertEqual(qmod.lookup_items_by_ref([{"id": "a", "ref": cell}], "acme/alpha#42", default_repo="other/beta"), [], cell)
            self.assertEqual(
                [(r["id"], r["matched_ref"]) for r in qmod.lookup_items_by_ref([{"id": "a", "ref": cell}], "other/beta#42", default_repo="other/beta")],
                [("a", "#42")],
                cell,
            )
            if extra_ref is not None:
                self.assertEqual(
                    [(r["id"], r["matched_ref"]) for r in qmod.lookup_items_by_ref([{"id": "a", "ref": cell}], extra_ref[0], default_repo="other/beta")],
                    [("a", extra_ref[1])],
                    cell,
                )

        for cell in (
            "https://github.com/acme/alpha #42 #99",
            "https://github.com/acme/alpha/issues/42 #99",
            "https://gitlab.example/acme/alpha (see #99)",
            "https://gitlab.example/acme/alpha, #99",
        ):
            self.assertEqual([r["id"] for r in qmod.lookup_items_by_ref([{"id": "a", "ref": cell}], "other/beta#99", default_repo="other/beta")], ["a"], cell)

        for make, expected_ids in (
            (lambda size: '[issue](https://github.com/acme/alpha/issues/42 "Title")', ["a"]),
            (lambda size: '[issue](https://github.com/acme/alpha/issues/42 "a)b")', ["a"]),
            (lambda size: "[issue](https://github.com/acme/alpha/issues/42", []),
            (lambda size: "[#42](https://gitlab.example/acme/alpha?project=acme/alpha #42)", []),
            (lambda size: "[" * (5000 // size), []),
            (lambda size: "[" * (5000 // size) + "]", []),
            (lambda size: "[a](x " * (1000 // size), []),
            (lambda size: "[x](<" * (8000 // size), []),
            (lambda size: "[x](<" * (8000 // size) + ">", []),
            (lambda size: "[x](a" * (8000 // size), []),
            (lambda size: "[x](a" * (8000 // size) + ")", []),
            (lambda size: "[x](a()" * (8000 // size), []),
            (lambda size: "[x](a (" * (4000 // size) + ")", []),
            (lambda size: "[x](a" * (32000 // size) + " " * (32000 // size) + "z", []),
            (lambda size: "[x](a (" * (32000 // size) + ")" + " " * (32000 // size) + "z", []),
            (lambda size: "[x] " * (4000 // size), []),
            (lambda size: "`" * (20000 // size), []),
            (lambda size: "[`" * (8000 // size) + "]", []),
            (lambda size: "[[" * (8000 // size), []),
            (lambda size: "[a" * (8000 // size) + "]", []),
            (lambda size: '[a](x "`") ' * (2000 // size) + "[b `c`]", []),
            (lambda size: "[fix [a](https://x.com/ " * (4000 // size) + "](https://gitlab/z)", []),
            (lambda size: "[fix [a](https://x.com/ b" * (4000 // size) + "]", []),
            (lambda size: "[fix [a](https://x.com/ " * (4000 // size) + ")" * (4000 // size), []),
            (lambda size: "a/b#1 " * (64000 // size), []),
            (lambda size: "github.com/a/b#1 " * (32000 // size), []),
            (lambda size: "https://example.com/" + ")" * (40000 // size), []),
            (lambda size: "https://example.com/" + "]" * (40000 // size), []),
            (lambda size: "https://example.com/" + "}" * (40000 // size), []),
        ):
            sample = make(1)
            elapsed, got = self._scan_cpu(qmod, sample)
            self.assertLess(elapsed, self.SCAN_CAP_CPU, f"scan used {elapsed:.3f}s CPU on {sample[:40]!r}")
            self.assertEqual(got, expected_ids, sample[:40])
            # Best-of-3 CPU times, one ratio, at most 6 scans per input and no retry. Inputs under SCAN_MIN_CPU are too
            # cheap to time and are not checked.
            if elapsed >= self.SCAN_MIN_CPU:
                small, _ = self._scan_cpu(qmod, make(self.SCAN_STEP))
                ratio = elapsed / max(small, 1e-4)
                self.assertLess(ratio, self.SCAN_RATIO_LIMIT, f"{self.SCAN_STEP}x the input took {ratio:.1f}x the CPU on {sample[:40]!r}")

        for idx, (cell, extra_tail) in enumerate((
            ('[acme/alpha#42](https://gitlab/team/app "Bug")', ""),
            ("[acme/alpha#42]", "\n- [acme/alpha#42]: https://gitlab/team/app\n"),
            ("[acme/alpha#42]", "\n> [acme/alpha#42]: https://gitlab/team/app\n"),
            ("[issue]", "\nExample reference\n[issue]: https://github.com/acme/alpha/issues/42\n"),
            ("[acme/alpha#42]", ""),
            ("[fix `]` acme/alpha#42](https://gitlab/team/app)", ""),
            ("[fix ``]` `` acme/alpha#42](https://gitlab/team/app)", ""),
            ("[fix ` acme/alpha#42](https://gitlab/team/app)", ""),
            ('[docs](https://example.org "use `") [fix `X` acme/alpha#42](https://gitlab/team/app)', ""),
            ('[docs](https://example.org "use ``") [fix ``]` `` acme/alpha#42](https://gitlab/team/app)', ""),
            ("[fix acme/alpha#42 [docs](https://x.com/docs](https://gitlab/team/app)", ""),
            ("acme/alpha other/beta#15 #42", ""),
            ("https://github.com/acme/alpha/issues/42/%2e%2e/43", ""),
        )):
            plan = self.plans / f"cli_reject_{idx}.md"
            _write_plan(plan, [f"| a | Work | pending | {cell} | no | | | |"], repo="other/beta")
            if extra_tail:
                plan.write_text(plan.read_text(encoding="utf-8") + extra_tail, encoding="utf-8")
            disp = _run_orch(self.assets, "item", str(plan), "a", "--dispatch", "step-1", "--assets", str(self.assets))
            self.assertEqual(disp.returncode, 0, disp.stdout + disp.stderr)
            receipts = Path(f"{plan}.dispatch.json")
            r_before, p_before = receipts.read_text(encoding="utf-8"), plan.read_text(encoding="utf-8")
            upd = _run_orch(self.assets, "item", str(plan), "--by-ref", "acme/alpha#42", "--state", "done", "--json", "--assets", str(self.assets))
            self.assertNotEqual(upd.returncode, 0, cell)
            self.assertEqual(plan.read_text(encoding="utf-8"), p_before)
            self.assertEqual(receipts.read_text(encoding="utf-8"), r_before)

        wip = self.plans / "cli_wip.md"
        _write_plan(wip, ["| a | Work | pending | [WIP] acme/alpha#42 | no | | | |"], repo="other/beta")
        wip_hit = _run_orch(self.assets, "item", str(wip), "--by-ref", "acme/alpha#42", "--json", "--assets", str(self.assets))
        self.assertEqual(wip_hit.returncode, 0, wip_hit.stdout + wip_hit.stderr)
        self.assertEqual([m["id"] for m in json.loads(wip_hit.stdout)["data"]["matches"]], ["a"])

        f3_cli = self.plans / "cli_f3_multi.md"
        _write_plan(f3_cli, ["| a | Work | pending | acme/alpha other/beta#15 #42 | no | | | |"], repo="other/beta")
        f3_42 = _run_orch(self.assets, "item", str(f3_cli), "--by-ref", "other/beta#42", "--json", "--assets", str(self.assets))
        self.assertEqual(f3_42.returncode, 0, f3_42.stdout + f3_42.stderr)
        self.assertEqual([(m["id"], m["matched_ref"]) for m in json.loads(f3_42.stdout)["data"]["matches"]], [("a", "#42")])
        f3_15 = _run_orch(self.assets, "item", str(f3_cli), "--by-ref", "other/beta#15", "--json", "--assets", str(self.assets))
        self.assertEqual(f3_15.returncode, 0, f3_15.stdout + f3_15.stderr)
        self.assertEqual([(m["id"], m["matched_ref"]) for m in json.loads(f3_15.stdout)["data"]["matches"]], [("a", "other/beta#15")])

        d3_plan = self.plans / "cli_d3_repeat.md"
        _write_plan(d3_plan, [f"| a | Work | pending | {'[x] ' * 4000} | no | | | |"], repo="other/beta")
        d3_plan.write_text(d3_plan.read_text(encoding="utf-8") + "\n[x]: https://gitlab/team/" + "a" * 4000 + "\n", encoding="utf-8")
        d3_hit = _run_orch(self.assets, "item", str(d3_plan), "--by-ref", "acme/alpha#42", "--json", "--assets", str(self.assets))
        self.assertEqual(d3_hit.returncode, 0, d3_hit.stdout + d3_hit.stderr)
        self.assertEqual(json.loads(d3_hit.stdout)["data"]["matches"], [])

    D3_STEP = 16
    D3_RATIO_LIMIT = 45

    def test_plan_with_repeated_reference_and_long_definition_is_read_in_linear_time(self) -> None:
        """The d3 plan (4000 `[x] ` in one cell plus a 4000-character reference definition) and 16x that, read and
        looked up in-process. The growth is a CPU ratio of best-of-3 scans per side (linear 15x to 20x, a quadratic read 100x or more
        measured on cores pinned under 2x oversubscription; the limit is the geometric middle), not a wall-clock limit on a subprocess."""
        spec = importlib.util.spec_from_file_location("orch_core_d3_test", ORCH)
        assert spec and spec.loader
        core = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(core)
        plans, queries = core._sibling_module("orch_plans"), core._sibling_module("orch_plan_queries")

        def write(size: int) -> str:
            path = self.plans / f"d3_scale_{size}.md"
            _write_plan(path, [f"| a | Work | pending | {'[x] ' * (4000 * size)} | no | | | |"], repo="other/beta")
            path.write_text(path.read_text(encoding="utf-8") + "\n[x]: https://gitlab/team/" + "a" * (4000 * size) + "\n", encoding="utf-8")
            return str(path)

        def scan(path: str) -> float:
            t0 = time.process_time()
            plan = core._read_plan(path, strict=True)
            queries.validate_item_markers(plan)
            queries.validate_single_current_state(plan["plain"], plans=plans)
            queries.validate_single_items_table(plan, plans=plans)
            matches = queries.lookup_items_by_ref(core._item_rows(plan), "acme/alpha#42", default_repo=core._plan_repo(plan, {"default_repo": None}))
            elapsed = time.process_time() - t0
            self.assertEqual(matches, [])
            return elapsed

        small_path, full_path = write(1), write(self.D3_STEP)
        small = full = float("inf")
        for _ in range(3):
            small = min(small, scan(small_path))
            full = min(full, scan(full_path))
            if full > 1.0:
                break
        self.assertLess(full, 1.0, f"d3 plan read used {full:.3f}s CPU: not linear")
        # One ratio, at most 6 scans, no retry. A read too cheap to time is not checked.
        if full >= 0.02:
            ratio = full / max(small, 1e-4)
            self.assertLess(ratio, self.D3_RATIO_LIMIT, f"{self.D3_STEP}x the d3 plan took {ratio:.1f}x the CPU")

    def test_legacy_second_table_duplicate_current_state_and_nbsp_parity(self) -> None:
        leg = self.plans / "legacy_two.md"
        leg.write_text(
            "# Plan\n\n## Current state\n"
            "| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| a | First | pending | #42 | no |\n\n"
            "| Item | What | Status | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| b | Second | pending | #42 | no |\n",
            encoding="utf-8",
        )
        disp = _run_orch(self.assets, "item", str(leg), "a", "--dispatch", "step-1", "--assets", str(self.assets))
        self.assertEqual(disp.returncode, 0, disp.stdout + disp.stderr)
        receipts = Path(f"{leg}.dispatch.json")
        r_before, p_before = receipts.read_text(encoding="utf-8"), leg.read_text(encoding="utf-8")
        self.assertNotEqual(_run_orch(self.assets, "item", str(leg), "--by-ref", "#42", "--json", "--assets", str(self.assets)).returncode, 0)
        self.assertNotEqual(_run_orch(self.assets, "item", str(leg), "--by-ref", "#42", "--state", "done", "--json", "--assets", str(self.assets)).returncode, 0)
        self.assertEqual(leg.read_text(encoding="utf-8"), p_before)
        self.assertEqual(receipts.read_text(encoding="utf-8"), r_before)

        aux = self.plans / "aux_and_fenced.md"
        aux.write_text(
            "# Plan\n\n## Current state\n| Key | Value |\n| --- | --- |\n| k | v |\n\n"
            "~~~md\n## Current state\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| x | Fake | pending | #42 | no |\n~~~\n\n"
            "  ## Current state\n"
            "| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| a | Real | pending | #42 | no |\n",
            encoding="utf-8",
        )
        aux_ok = _run_orch(self.assets, "item", str(aux), "--by-ref", "#42", "--json", "--assets", str(self.assets))
        self.assertEqual(aux_ok.returncode, 0, aux_ok.stdout + aux_ok.stderr)
        self.assertEqual([m["id"] for m in json.loads(aux_ok.stdout)["data"]["matches"]], ["a"])

        for idx, second_heading in enumerate((
            "## Current state",
            "## Current state (release (v2))",
            "## Current state (2026-12-21) (UTC)",
            "## Current state\u00a0",
            "### Current state",
        )):
            with self.subTest(second_heading=second_heading):
                dup = self.plans / f"dup_current_{idx}.md"
                dup.write_text(
                    "# Plan\n\n## Current state\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| a | First | pending | #42 | no |\n\n"
                    f"{second_heading}\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| b | Second | pending | #42 | no |\n",
                    encoding="utf-8",
                )
                disp_d = _run_orch(self.assets, "item", str(dup), "a", "--dispatch", "step-1", "--assets", str(self.assets))
                self.assertEqual(disp_d.returncode, 0, disp_d.stdout + disp_d.stderr)
                d_rec = Path(f"{dup}.dispatch.json")
                dr_before, dp_before = d_rec.read_text(encoding="utf-8"), dup.read_text(encoding="utf-8")
                self.assertNotEqual(_run_orch(self.assets, "item", str(dup), "--by-ref", "#42", "--json", "--assets", str(self.assets)).returncode, 0)
                self.assertNotEqual(_run_orch(self.assets, "item", str(dup), "--by-ref", "#42", "--state", "done", "--json", "--assets", str(self.assets)).returncode, 0)
                self.assertEqual(dup.read_text(encoding="utf-8"), dp_before)
                self.assertEqual(d_rec.read_text(encoding="utf-8"), dr_before)

        nbsp_out = self.plans / "nbsp_out.md"
        _write_plan(nbsp_out, ["| a | Work | pending | acme/alpha#42 | no | | | |"], repo="other/beta\u00a0")
        self.assertEqual(json.loads(_run_orch(self.assets, "item", str(nbsp_out), "--by-ref", "#42", "--json", "--assets", str(self.assets)).stdout)["data"]["matches"], [])
        nbsp_in = self.plans / "nbsp_in.md"
        _write_plan(nbsp_in, ["| a | Work | pending | #42 | no | | | |"], repo="acme/alpha\u00a0")
        self.assertEqual([m["id"] for m in json.loads(_run_orch(self.assets, "item", str(nbsp_in), "--by-ref", "acme/alpha#42", "--json", "--assets", str(self.assets)).stdout)["data"]["matches"]], ["a"])
        nbsp_m = self.plans / "nbsp_marker.md"
        nbsp_m.write_text("# Plan\n\n## Current state\nRepo: acme/alpha\n<!-- orch:items:start -->\u00a0\n| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| a | Row | pending | #42 | no |\n<!-- orch:items:end -->\u00a0\n", encoding="utf-8")
        self.assertEqual([m["id"] for m in json.loads(_run_orch(self.assets, "item", str(nbsp_m), "--by-ref", "acme/alpha#42", "--json", "--assets", str(self.assets)).stdout)["data"]["matches"]], ["a"])


if __name__ == "__main__":
    unittest.main()
