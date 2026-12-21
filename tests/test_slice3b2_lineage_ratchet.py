"""Tests for pure-Git lineage metrics, deps fingerprints, monolith guard, blob carry-over, and Scope Ratchet."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest
from unittest.mock import patch

from tests._isolation import isolate_module
from tests._orch_test_support import orch

setUpModule = isolate_module
lineage = orch._sibling_module("orch_review_lineage")
audit = orch._sibling_module("orch_review_adjudicate")


def _git(cwd: Path, *args: str) -> str:
    proc = subprocess.run(
        ["git", *args],
        cwd=cwd,
        check=True,
        capture_output=True,
        text=True,
    )
    return proc.stdout.strip()


def _init_repo(path: Path) -> str:
    _git(path, "init", "-b", "main")
    _git(path, "config", "user.email", "test@example.com")
    _git(path, "config", "user.name", "Test User")
    (path / "pkg").mkdir()
    (path / "pkg" / "target.py").write_text("VALUE = 1\n")
    (path / "pkg" / "sibling_a.py").write_text("A = 1\n")
    (path / "pkg" / "sibling_b.py").write_text("B = 1\n")
    _git(path, "add", ".")
    _git(path, "commit", "-m", "initial")
    return _git(path, "rev-parse", "HEAD")


class LineageRatchetTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.repo = Path(self.tmp.name)
        self.base = _init_repo(self.repo)

    def _commit(self, relpath: str, content: str, msg: str = "update") -> str:
        target = self.repo / relpath
        target.parent.mkdir(parents=True, exist_ok=True)
        target.write_text(content)
        _git(self.repo, "add", relpath)
        _git(self.repo, "commit", "-m", msg)
        return _git(self.repo, "rev-parse", "HEAD")

    def test_deps_fingerprint_tracks_siblings_and_base_tree(self):
        fp1 = lineage.compute_deps_fingerprint(self.repo, self.base, "pkg/target.py")
        fp2 = lineage.compute_deps_fingerprint(self.repo, self.base, "pkg/target.py")
        self.assertEqual(fp1, fp2)

        head_target = self._commit("pkg/target.py", "VALUE = 2\n", "edit target")
        self.assertEqual(fp1, lineage.compute_deps_fingerprint(self.repo, head_target, "pkg/target.py"))

        head_sibling = self._commit("pkg/sibling_a.py", "A = 2\n", "edit sibling")
        fp_sibling = lineage.compute_deps_fingerprint(self.repo, head_sibling, "pkg/target.py")
        self.assertNotEqual(fp1, fp_sibling)

        fp_base_old = lineage.compute_deps_fingerprint(self.repo, head_sibling, "pkg/target.py", base=self.base)
        fp_base_new = lineage.compute_deps_fingerprint(self.repo, head_sibling, "pkg/target.py", base=head_target)
        self.assertNotEqual(fp_base_old, fp_base_new)

        head_new_dir = self._commit("newpkg/mod.py", "X = 1\n", "add newpkg")
        fp_new_dir = lineage.compute_deps_fingerprint(self.repo, head_new_dir, "newpkg/mod.py", base=self.base)
        self.assertEqual(len(fp_new_dir), 64)

    def test_deps_fingerprint_rejects_unsafe_paths(self):
        for bad in ("", "/etc/passwd", "../pkg/target.py", "pkg/../target.py", "C:/foo.py", "pkg\\a.py", "a\x00b"):
            with self.subTest(bad=bad):
                with self.assertRaises(ValueError):
                    lineage.compute_deps_fingerprint(self.repo, self.base, bad)

    def test_collect_lineage_metrics_prod_and_docs_only(self):
        head_prod = self._commit("pkg/target.py", "VALUE = 1\nEXTRA = 2\n", "prod edit")
        self._commit("docs/guide.md", "line1\nline2\nline3\n", "doc edit")
        head_mixed = _git(self.repo, "rev-parse", "HEAD")

        metrics_mixed = lineage.collect_lineage_metrics(self.repo, self.base, head_mixed)
        self.assertEqual(metrics_mixed["prod_files"], ["pkg/target.py"])
        self.assertEqual(metrics_mixed["prod_loc"], 1)
        self.assertEqual(metrics_mixed["effective_loc"], 1)

        self._commit("docs/notes.md", "a\nb\nc\n", "more docs")
        self._commit("pnpm-lock.yaml", "x\ny\nz\nw\n", "lockfile")
        head_docs = _git(self.repo, "rev-parse", "HEAD")
        metrics_docs = lineage.collect_lineage_metrics(self.repo, head_prod, head_docs)
        self.assertEqual(metrics_docs["prod_files"], [])
        self.assertEqual(metrics_docs["all_files"], ["docs/guide.md", "docs/notes.md"])
        self.assertEqual(metrics_docs["prod_loc"], 0)
        self.assertEqual(metrics_docs["effective_loc"], 6)

    def test_evaluate_lineage_guard_and_degraded_mode(self):
        self.assertEqual(lineage.evaluate_lineage_guard(1, 1200, 1200), {"allow": True})
        blocked = lineage.evaluate_lineage_guard(2, 1200, 1200)
        self.assertFalse(blocked["allow"])
        self.assertEqual(blocked["reason"], "lineage-split-required")
        self.assertEqual(lineage.evaluate_lineage_guard(2, 600, 1200), {"allow": True})
        self.assertEqual(lineage.evaluate_lineage_guard(2, 601, 1202), {"allow": True})

        for env in ({"AO_NO_DAEMON": "1"}, {"AO_ENGINE": "python"}):
            with self.subTest(env=env), patch.dict(os.environ, env, clear=False):
                self.assertTrue(lineage.is_degraded())
                self.assertEqual(
                    lineage.evaluate_lineage_guard(3, 1500, 1500),
                    {
                        "allow": False,
                        "reason": "lineage-split-required",
                        "depth": 3,
                        "effective_loc": 1500,
                        "parent_loc": 1500,
                    },
                )

    def test_collapse_certified_blobs(self):
        target_sha = _git(self.repo, "rev-parse", f"{self.base}:pkg/target.py")
        target_fp = lineage.compute_deps_fingerprint(self.repo, self.base, "pkg/target.py", base=self.base)
        prior = {"pkg/target.py": {"blob_sha": target_sha, "deps_fingerprint": target_fp}}

        cert, uncert = lineage.collapse_certified_blobs(
            self.repo, self.base, ["pkg/target.py", "pkg/sibling_a.py"], prior, base=self.base
        )
        self.assertEqual(cert, ["pkg/target.py"])
        self.assertEqual(uncert, ["pkg/sibling_a.py"])

        head_sibling = self._commit("pkg/sibling_a.py", "A = 99\n", "touch sibling")
        cert2, uncert2 = lineage.collapse_certified_blobs(
            self.repo, head_sibling, ["pkg/target.py"], prior, base=self.base
        )
        self.assertEqual(cert2, [])
        self.assertEqual(uncert2, ["pkg/target.py"])

        with patch.dict(os.environ, {"AO_NO_DAEMON": "1"}, clear=False):
            cert3, uncert3 = lineage.collapse_certified_blobs(
                self.repo, self.base, ["pkg/target.py"], prior, base=self.base
            )
            self.assertEqual(cert3, [])
            self.assertEqual(uncert3, ["pkg/target.py"])

    def test_collapse_rejects_missing_blob_invalid_paths_and_literal_colon(self):
        target_sha = _git(self.repo, "rev-parse", f"{self.base}:pkg/target.py")
        target_fp = lineage.compute_deps_fingerprint(self.repo, self.base, "pkg/target.py", base=self.base)
        prior = {"pkg/target.py": {"blob_sha": target_sha, "deps_fingerprint": target_fp}}

        cert_str, uncert_str = lineage.collapse_certified_blobs(
            self.repo, self.base, "ab", {"a": prior["pkg/target.py"]}, base=self.base
        )
        self.assertEqual((cert_str, uncert_str), ([], []))
        cert_nested, uncert_nested = lineage.collapse_certified_blobs(
            self.repo, self.base, [["pkg/target.py"]], prior, base=self.base
        )
        self.assertEqual((cert_nested, uncert_nested), ([], [["pkg/target.py"]]))

        colon_file = self.repo / ":notes.py"
        colon_file.write_text("X = 1\n")
        _git(self.repo, "--literal-pathspecs", "add", "--", ":notes.py")
        _git(self.repo, "commit", "-m", "add colon path")
        colon_head = _git(self.repo, "rev-parse", "HEAD")
        colon_sha = _git(self.repo, "rev-parse", f"{colon_head}::notes.py")
        colon_fp = lineage.compute_deps_fingerprint(self.repo, colon_head, ":notes.py", base=colon_head)
        cert_colon, uncert_colon = lineage.collapse_certified_blobs(
            self.repo, colon_head, [":notes.py"], {":notes.py": {"blob_sha": colon_sha, "deps_fingerprint": colon_fp}},
            base=colon_head,
        )
        self.assertEqual((cert_colon, uncert_colon), ([":notes.py"], []))

        obj_path = self.repo / ".git" / "objects" / target_sha[:2] / target_sha[2:]
        if obj_path.exists():
            obj_path.chmod(0o644)
            obj_path.unlink()
            cert_miss, uncert_miss = lineage.collapse_certified_blobs(
                self.repo, self.base, ["pkg/target.py"], prior, base=self.base
            )
            self.assertEqual((cert_miss, uncert_miss), ([], ["pkg/target.py"]))

    def test_guard_rejects_unsafe_integer(self):
        with self.assertRaises(ValueError):
            lineage.evaluate_lineage_guard(2, 700, 800, monolith_loc=2**53)

    def test_collapse_fails_closed_when_git_root_missing(self):
        missing = self.repo / "does-not-exist"
        cert, uncert = lineage.collapse_certified_blobs(
            missing, self.base, ["pkg/target.py"], {"pkg/target.py": {"blob_sha": "x", "deps_fingerprint": "y"}}
        )
        self.assertEqual((cert, uncert), ([], ["pkg/target.py"]))

    def test_collapse_fails_closed_when_ls_tree_raises(self):
        target_sha = _git(self.repo, "rev-parse", f"{self.base}:pkg/target.py")
        prior = {"pkg/target.py": {"blob_sha": target_sha, "deps_fingerprint": "y"}}
        with patch.object(lineage, "_head_blob_map", side_effect=ValueError("git command failed: timeout")):
            cert, uncert = lineage.collapse_certified_blobs(self.repo, self.base, ["pkg/target.py"], prior)
        self.assertEqual((cert, uncert), ([], ["pkg/target.py"]))

    def test_scope_ratchet_in_projected(self):
        base_row = {"finding_classes": {"other": 2, "security": 1}, "lineage_depth": 0}
        self.assertEqual(audit.projected(base_row, {}), {"other": 2, "security": 1})

        v2_row = {"finding_classes": {"other": 2, "security": 1, "hang": 1}, "lineage_depth": 1}
        self.assertEqual(audit.projected(v2_row, {}), {"follow-up": 2, "security": 1, "hang": 1})
        self.assertEqual(
            audit.projected(v2_row, {"block_other_in_delta": True}),
            {"other": 2, "security": 1, "hang": 1},
        )
        with patch.dict(os.environ, {"AO_ENGINE": "python"}, clear=False):
            self.assertEqual(audit.projected(v2_row, {}), {"follow-up": 2, "security": 1, "hang": 1})

        bool_row = {"finding_classes": {"other": 1}, "lineage_depth": True}
        self.assertEqual(audit.projected(bool_row, {}), {"other": 1})


    def test_deps_fingerprint_invalidates_on_subdir_edit(self):
        head_sub = self._commit("pkg/sub/helper.py", "H = 1\n", "add subdir file")
        target_sha = _git(self.repo, "rev-parse", f"{head_sub}:pkg/target.py")
        fp_before = lineage.compute_deps_fingerprint(self.repo, head_sub, "pkg/target.py", base=head_sub)
        prior = {"pkg/target.py": {"blob_sha": target_sha, "deps_fingerprint": fp_before}}

        cert_before, uncert_before = lineage.collapse_certified_blobs(
            self.repo, head_sub, ["pkg/target.py"], prior, base=head_sub
        )
        self.assertEqual((cert_before, uncert_before), (["pkg/target.py"], []))

        head_sub2 = self._commit("pkg/sub/helper.py", "H = 2\n", "edit subdir file")
        fp_after = lineage.compute_deps_fingerprint(self.repo, head_sub2, "pkg/target.py", base=head_sub)
        self.assertNotEqual(fp_before, fp_after)

        cert_after, uncert_after = lineage.collapse_certified_blobs(
            self.repo, head_sub2, ["pkg/target.py"], prior, base=head_sub
        )
        self.assertEqual((cert_after, uncert_after), ([], ["pkg/target.py"]))

    def test_deps_fingerprint_matches_typescript_parity(self):
        import json
        import shutil

        head_sub = self._commit("pkg/sub/helper.py", "H = 1\n", "add subdir for parity")
        fp_py_no_base = lineage.compute_deps_fingerprint(self.repo, head_sub, "pkg/target.py")
        fp_py_with_base = lineage.compute_deps_fingerprint(self.repo, head_sub, "pkg/target.py", base=self.base)

        if not shutil.which("node"):
            self.skipTest("node not installed")
        entries = _git(self.repo, "ls-tree", f"{head_sub}:pkg").splitlines()
        siblings = {}
        for line in entries:
            meta, name = line.split("\t", 1)
            _, obj_type, oid = meta.split(" ")
            if obj_type in ("blob", "tree") and name != "target.py":
                siblings[name] = oid
        base_tree = _git(self.repo, "rev-parse", f"{self.base}:pkg")
        ts_path = Path(__file__).resolve().parent.parent / "engine" / "src" / "state-store" / "lineage-pack.ts"
        script = (
            f'import {{ computeDepsFingerprint }} from {json.dumps(str(ts_path))};'
            f'const s = {json.dumps(siblings)};'
            'console.log(JSON.stringify(['
            'computeDepsFingerprint("pkg/target.py", s),'
            f'computeDepsFingerprint("pkg/target.py", s, {json.dumps(base_tree)})'
            ']));'
        )
        proc = subprocess.run(
            ["node", "--experimental-strip-types", "-e", script],
            check=True,
            capture_output=True,
            text=True,
        )
        fp_ts_no_base, fp_ts_with_base = json.loads(proc.stdout)
        self.assertEqual(fp_py_no_base, fp_ts_no_base)
        self.assertEqual(fp_py_with_base, fp_ts_with_base)


if __name__ == "__main__":
    unittest.main()
