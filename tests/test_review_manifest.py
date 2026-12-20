"""Tests for dirty-tree candidate manifest computation, commit binding, and delta-vs-full coverage."""

import json
import os
import stat
import subprocess
import unittest
from unittest import mock

from tests._isolation import isolate_module
from tests.test_land_receipts import ReceiptFixture
from tests.test_retro_stack import ORCH, RetroWorkspace

import sys
from pathlib import Path

sys.path.insert(0, str(Path(ORCH).parent))
import orch_review_manifest as manifest

setUpModule = isolate_module


class ManifestHelperTests(RetroWorkspace):
    def setUp(self):
        super().setUp()
        self.git("init", "-q")
        self.git("config", "user.name", "Test")
        self.git("config", "user.email", "test@example.invalid")
        (self.root / "keep.txt").write_text("base-keep\n", encoding="utf-8")
        (self.root / "remove.txt").write_text("base-remove\n", encoding="utf-8")
        (self.root / "exec.sh").write_text("#!/bin/sh\necho hi\n", encoding="utf-8")
        (self.root / "link").symlink_to("target-a")
        self.git("add", ".")
        self.git("commit", "-m", "base")
        self.base = self.git("rev-parse", "HEAD")

    def test_working_tree_and_committed_manifests_match_across_file_types_and_deletions(self):
        (self.root / "keep.txt").write_bytes(b"\x00modified\n")
        (self.root / "remove.txt").unlink()
        os.chmod(self.root / "exec.sh", 0o755)
        (self.root / "link").unlink()
        (self.root / "link").symlink_to("target-b")
        (self.root / "added.txt").write_text("new untracked\n", encoding="utf-8")
        (self.root / "sub").mkdir()
        (self.root / "sub/nested.txt").write_text("nested\n", encoding="utf-8")

        wt_entries = manifest.working_tree_entries(self.root, self.base)
        wt_digest = manifest.working_tree_manifest(self.root, self.base)
        self.assertEqual(wt_digest, manifest.range_manifest(self.root, self.base, self.base, dirty=True))
        self.assertIn((b"remove.txt", manifest.DELETED_MODE, manifest.DELETED_DIGEST), wt_entries)
        self.assertIn((b"exec.sh", b"100755", manifest.hashlib.sha256(b"#!/bin/sh\necho hi\n").digest()), wt_entries)
        self.assertIn((b"link", b"120000", manifest.hashlib.sha256(b"target-b").digest()), wt_entries)

        self.git("add", "-A")
        self.git("commit", "-m", "commit exact working tree")
        head = self.git("rev-parse", "HEAD")

        committed_entries = manifest.committed_entries(self.root, self.base, head)
        committed_digest = manifest.committed_manifest(self.root, self.base, head)
        self.assertEqual(committed_entries, wt_entries)
        self.assertEqual(committed_digest, wt_digest)
        self.assertEqual(committed_digest, manifest.range_manifest(self.root, self.base, head, dirty=False))

    def test_deletion_is_distinct_from_empty_file(self):
        (self.root / "remove.txt").unlink()
        deleted_digest = manifest.working_tree_manifest(self.root, self.base)
        (self.root / "remove.txt").write_bytes(b"")
        empty_digest = manifest.working_tree_manifest(self.root, self.base)
        self.assertNotEqual(deleted_digest, empty_digest)

    def test_reverted_edit_back_to_base_matches_committed_tree(self):
        (self.root / "keep.txt").write_text("changed\n", encoding="utf-8")
        self.git("commit", "-am", "h0")
        (self.root / "keep.txt").write_text("base-keep\n", encoding="utf-8")
        (self.root / "extra.txt").write_text("only-change\n", encoding="utf-8")
        wt_digest = manifest.working_tree_manifest(self.root, self.base)
        self.git("add", "-A")
        self.git("commit", "-m", "revert keep and add extra")
        head = self.git("rev-parse", "HEAD")
        self.assertEqual(wt_digest, manifest.committed_manifest(self.root, self.base, head))

    def test_fails_closed_on_submodule_gitlink(self):
        self.git("update-index", "--add", "--cacheinfo", f"160000,{self.base},submod")
        with self.assertRaises(manifest.ManifestError):
            manifest.working_tree_manifest(self.root, self.base)
        self.git("commit", "-m", "add gitlink")
        head = self.git("rev-parse", "HEAD")
        with self.assertRaises(manifest.ManifestError):
            manifest.committed_manifest(self.root, self.base, head)

    def test_fails_closed_on_special_file_fifo(self):
        target = self.root / "keep.txt"
        target.unlink()
        os.mkfifo(target)
        with self.assertRaises(manifest.ManifestError):
            manifest.working_tree_manifest(self.root, self.base)

    def test_fails_closed_on_unreadable_file(self):
        secret = self.root / "unreadable.txt"
        secret.write_text("hidden\n", encoding="utf-8")
        os.chmod(secret, 0)
        try:
            if os.geteuid() != 0:
                with self.assertRaises(manifest.ManifestError):
                    manifest.working_tree_manifest(self.root, self.base)
        finally:
            os.chmod(secret, stat.S_IRUSR | stat.S_IWUSR)

    def test_filemode_false_still_detects_chmod_both_directions(self):
        self.git("config", "core.filemode", "false")
        os.chmod(self.root / "keep.txt", 0o755)
        (self.root / "extra.txt").write_text("edited\n", encoding="utf-8")
        wt_plus = manifest.working_tree_entries(self.root, self.base)
        self.assertIn((b"keep.txt", b"100755", manifest.hashlib.sha256(b"base-keep\n").digest()), wt_plus)
        wt_plus_digest = manifest.working_tree_manifest(self.root, self.base)
        self.git("add", "-A")
        self.git("commit", "-m", "commit under filemode false without chmod +x")
        head_plus = self.git("rev-parse", "HEAD")
        self.assertNotEqual(wt_plus_digest, manifest.committed_manifest(self.root, self.base, head_plus))
        self.git("update-index", "--chmod=+x", "keep.txt")
        self.git("commit", "--amend", "--no-edit")
        self.assertEqual(wt_plus_digest, manifest.committed_manifest(self.root, self.base, self.git("rev-parse", "HEAD")))

        self.git("reset", "--hard", self.base)
        self.git("update-index", "--chmod=+x", "exec.sh")
        self.git("commit", "-m", "make exec executable in base")
        exec_base = self.git("rev-parse", "HEAD")
        self.git("config", "core.filemode", "false")
        os.chmod(self.root / "exec.sh", 0o644)
        (self.root / "extra2.txt").write_text("edited\n", encoding="utf-8")
        wt_minus = manifest.working_tree_entries(self.root, exec_base)
        self.assertIn((b"exec.sh", b"100644", manifest.hashlib.sha256(b"#!/bin/sh\necho hi\n").digest()), wt_minus)
        wt_minus_digest = manifest.working_tree_manifest(self.root, exec_base)
        self.git("add", "-A")
        self.git("commit", "-m", "commit under filemode false without chmod -x")
        head_minus = self.git("rev-parse", "HEAD")
        self.assertNotEqual(wt_minus_digest, manifest.committed_manifest(self.root, exec_base, head_minus))
        self.git("update-index", "--chmod=-x", "exec.sh")
        self.git("commit", "--amend", "--no-edit")
        self.assertEqual(wt_minus_digest, manifest.committed_manifest(self.root, exec_base, self.git("rev-parse", "HEAD")))

    def test_fails_closed_on_unmerged_index(self):
        self.git("checkout", "-q", "-b", "side")
        (self.root / "keep.txt").write_text("side\n", encoding="utf-8")
        self.git("commit", "-am", "side")
        self.git("checkout", "-q", self.base)
        (self.root / "keep.txt").write_text("main\n", encoding="utf-8")
        self.git("commit", "-am", "main")
        subprocess.run(["git", "merge", "side"], cwd=self.root, capture_output=True)
        with self.assertRaises(manifest.ManifestError):
            manifest.working_tree_manifest(self.root, self.base)


class DirtyManifestBindingTests(RetroWorkspace):
    def setUp(self):
        super().setUp()
        self.repo = self.root / "checkout"
        self.repo.mkdir()
        self.git("init", "-q", cwd=self.repo)
        self.git("config", "user.name", "Test", cwd=self.repo)
        self.git("config", "user.email", "test@example.invalid", cwd=self.repo)
        (self.repo / "app.txt").write_text("base\n", encoding="utf-8")
        self.git("add", "app.txt", cwd=self.repo)
        self.git("commit", "-m", "base", cwd=self.repo)
        self.base = self.git("rev-parse", "HEAD", cwd=self.repo)
        self.git("remote", "add", "origin", ".", cwd=self.repo)
        self.git("update-ref", "refs/remotes/origin/main", self.base, cwd=self.repo)
        self.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main", cwd=self.repo)
        (self.repo / "app.txt").write_text("initial\n", encoding="utf-8")
        self.git("commit", "-am", "initial", cwd=self.repo)
        self.head = self.git("rev-parse", "HEAD", cwd=self.repo)

    def review(self, run_id="r1", *extra, head=None, result="clean"):
        return self.orch(
            "review-round", "--repo-dir", self.repo, "--ref", "EX-936", "--run-id", run_id,
            "--base", self.base, "--head", head or self.head, "--evidence", "checks:passed",
            "--result", result, *extra,
        )

    def land(self, *extra):
        return self.orch("land-check", "--repo", self.repo, "--ref", "EX-936", "--risk", "low", *extra)

    def test_dirty_tree_clean_review_binds_to_exact_commit(self):
        (self.repo / "app.txt").write_text("reviewed dirty\n", encoding="utf-8")
        rc, out = self.review("r1")
        self.assertEqual(rc, 0, out)
        row = next(r for r in self.rows() if r["event"] == "review-round")
        self.assertTrue(row["dirty"])
        self.assertTrue(manifest.valid_digest(row["candidate_manifest_sha256"]))
        self.git("add", "-A", cwd=self.repo)
        self.git("commit", "-m", "exact commit", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_dirty_tree_with_zero_prior_commits_binds_to_exact_commit(self):
        self.git("reset", "--hard", self.base, cwd=self.repo)
        (self.repo / "app.txt").write_text("first edit\n", encoding="utf-8")
        rc, out = self.review("r0", head=self.base)
        self.assertEqual(rc, 0, out)
        self.git("add", "-A", cwd=self.repo)
        self.git("commit", "-m", "first commit", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_dirty_tree_manifest_holds_on_byte_mode_extra_or_removed_change(self):
        for mutation in ("byte", "mode", "extra", "deleted", "malformed", "legacy_missing"):
            with self.subTest(mutation=mutation):
                self.ledger.unlink(missing_ok=True)
                self.git("reset", "--hard", self.head, cwd=self.repo)
                (self.repo / "extra.txt").unlink(missing_ok=True)
                (self.repo / "app.txt").write_text("reviewed dirty\n", encoding="utf-8")
                rc, out = self.review(f"r-{mutation}")
                self.assertEqual(rc, 0, out)
                if mutation == "byte":
                    (self.repo / "app.txt").write_text("reviewed dirtz\n", encoding="utf-8")
                elif mutation == "mode":
                    os.chmod(self.repo / "app.txt", 0o755)
                elif mutation == "extra":
                    (self.repo / "extra.txt").write_text("unreviewed\n", encoding="utf-8")
                elif mutation == "deleted":
                    (self.repo / "app.txt").unlink()
                elif mutation == "malformed":
                    rows = self.rows()
                    for row in rows:
                        if row["event"] == "review-round":
                            row["candidate_manifest_sha256"] = "not-a-sha"
                    self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
                elif mutation == "legacy_missing":
                    rows = self.rows()
                    for row in rows:
                        row.pop("candidate_manifest_sha256", None)
                    self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
                self.git("add", "-A", cwd=self.repo)
                self.git("commit", "-m", f"commit-{mutation}", cwd=self.repo)
                rc, out = self.land()
                self.assertEqual(rc, 3, out)
                self.assertIn("hold landing", out)
                self.assertNotIn("land now", out)

    def test_dirty_tree_manifest_works_at_cap_and_rejects_implementer_run(self):
        self.assets.write_text("preferences: {review: {max_rounds: 1}}\n")
        (self.repo / "app.txt").write_text("at cap\n", encoding="utf-8")
        rc, out = self.review("r1")
        self.assertEqual(rc, 0, out)
        self.git("add", "-A", cwd=self.repo)
        self.git("commit", "-m", "at cap", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

        self.ledger.unlink()
        self.git("reset", "--hard", self.head, cwd=self.repo)
        rc, out = self.orch("review-round", "--repo-dir", self.repo, "--ref", "EX-936", "--self", "--run-id", "impl-run")
        self.assertEqual(rc, 0, out)
        (self.repo / "app.txt").write_text("self run\n", encoding="utf-8")
        rc, out = self.review("impl-run")
        self.assertEqual(rc, 0, out)
        self.git("add", "-A", cwd=self.repo)
        self.git("commit", "-m", "self run commit", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 3, out)
        self.assertNotIn("land now", out)

    def test_manifest_binding_does_not_bypass_unexecuted_or_later_findings(self):
        report = self.root / "unexec.md"
        (self.repo / "app.txt").write_text("dirty unexec\n", encoding="utf-8")
        report.write_text("VERDICT: clean\nUNEXECUTED: unit tests\n", encoding="utf-8")
        rc, out = self.orch(
            "review-round", "--repo-dir", self.repo, "--ref", "EX-936", "--run-id", "r-unexec",
            "--base", self.base, "--head", self.head, "--evidence", "checks:passed",
            "--from-report", report,
        )
        self.assertEqual(rc, 3, out)
        self.git("add", "-A", cwd=self.repo)
        self.git("commit", "-m", "unexec commit", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 3, out)
        self.assertNotIn("land now", out)

        self.ledger.unlink()
        self.git("reset", "--hard", self.head, cwd=self.repo)
        (self.repo / "app.txt").write_text("reviewed\n", encoding="utf-8")
        rc, out = self.review("r1")
        self.assertEqual(rc, 0, out)
        rc, out = self.review("bad", "--finding-class", "other", result="findings")
        self.assertEqual(rc, 0, out)
        self.git("commit", "-am", "reviewed", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 3, out)
        self.assertIn("later dirty review has unresolved findings", out)
        self.assertNotIn("land now", out)

        self.ledger.unlink()
        self.git("reset", "--hard", self.head, cwd=self.repo)
        (self.repo / "app.txt").write_text("reviewed\n", encoding="utf-8")
        rc, out = self.review("r1")
        self.assertEqual(rc, 0, out)
        rc, out = self.review("bad-uncertain", "--finding-class", "other", result="findings")
        self.assertEqual(rc, 0, out)
        rows = self.rows()
        for row in rows:
            if row.get("run_id") == "bad-uncertain":
                row.pop("candidate_manifest_sha256", None)
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows))
        self.git("commit", "-am", "reviewed", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 3, out)
        self.assertIn("later dirty review has unresolved findings", out)
        self.assertNotIn("land now", out)

        self.ledger.unlink()
        self.git("reset", "--hard", self.head, cwd=self.repo)
        (self.repo / "app.txt").write_text("buggy\n", encoding="utf-8")
        rc, out = self.review("bad-first", "--finding-class", "other", result="findings")
        self.assertEqual(rc, 0, out)
        (self.repo / "app.txt").write_text("fixed\n", encoding="utf-8")
        rc, out = self.review("clean-after-fix")
        self.assertEqual(rc, 0, out)
        self.git("commit", "-am", "fixed", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_cli_filemode_false_holds_when_chmod_not_committed(self):
        for direction in ("+x", "-x"):
            with self.subTest(direction=direction):
                self.ledger.unlink(missing_ok=True)
                self.git("reset", "--hard", self.base, cwd=self.repo)
                (self.repo / "z.txt").unlink(missing_ok=True)
                if direction == "-x":
                    self.git("update-index", "--chmod=+x", "app.txt", cwd=self.repo)
                    os.chmod(self.repo / "app.txt", 0o755)
                    self.git("commit", "-m", "exec base", cwd=self.repo)
                    base = self.git("rev-parse", "HEAD", cwd=self.repo)
                    self.git("update-ref", "refs/remotes/origin/main", base, cwd=self.repo)
                else:
                    base = self.base
                self.git("config", "core.filemode", "false", cwd=self.repo)
                os.chmod(self.repo / "app.txt", 0o755 if direction == "+x" else 0o644)
                (self.repo / "z.txt").write_text("added\n", encoding="utf-8")
                self.git("add", "z.txt", cwd=self.repo)
                label = "plus" if direction == "+x" else "minus"
                rc, out = self.orch(
                    "review-round", "--repo-dir", self.repo, "--ref", "EX-936", "--run-id", f"r-{label}",
                    "--base", base, "--head", base, "--evidence", "checks:passed", "--result", "clean",
                )
                self.assertEqual(rc, 0, out)
                self.git("commit", "-m", "commit z only", cwd=self.repo)
                rc, out = self.land("--base", base)
                self.assertEqual(rc, 3, out)
                self.assertIn("manifest not applied: committed tree differs from the reviewed working tree", out)
                self.assertNotIn("land now", out)

    def test_assume_unchanged_and_skip_worktree_fail_closed(self):
        for flag in ("--assume-unchanged", "--skip-worktree"):
            with self.subTest(flag=flag):
                self.ledger.unlink(missing_ok=True)
                self.git("update-index", "--no-assume-unchanged", "--no-skip-worktree", "app.txt", cwd=self.repo)
                self.git("reset", "--hard", self.base, cwd=self.repo)
                (self.repo / "z.txt").unlink(missing_ok=True)
                self.git("update-index", flag, "app.txt", cwd=self.repo)
                (self.repo / "z.txt").write_text("staged\n", encoding="utf-8")
                self.git("add", "z.txt", cwd=self.repo)
                (self.repo / "app.txt").write_text("reviewed\n", encoding="utf-8")
                label = flag.lstrip("-").replace("-", "_")
                rc, out = self.review(f"r-{label}", head=self.base)
                self.assertEqual(rc, 0, out)
                row = next(r for r in self.rows() if r["event"] == "review-round")
                self.assertNotIn("candidate_manifest_sha256", row)
                self.git("commit", "-am", "tested", cwd=self.repo)
                rc, out = self.land("--base", self.base)
                self.assertEqual(rc, 3, out)
                self.assertNotIn("land now", out)
        self.git("update-index", "--no-assume-unchanged", "--no-skip-worktree", "app.txt", cwd=self.repo)

    def test_unreadable_dir_and_untracked_fifo_fail_closed(self):
        if os.geteuid() != 0:
            sub = self.repo / "sub"
            sub.mkdir()
            (sub / "a.txt").write_text("hidden\n", encoding="utf-8")
            (self.repo / "app.txt").write_text("reviewed\n", encoding="utf-8")
            os.chmod(sub, 0)
            try:
                rc, out = self.review("r-unreadable-dir")
                self.assertEqual(rc, 0, out)
                row = next(r for r in self.rows() if r["event"] == "review-round")
                self.assertNotIn("candidate_manifest_sha256", row)
            finally:
                os.chmod(sub, 0o755)
            self.git("commit", "-am", "tested", cwd=self.repo)
            rc, out = self.land()
            self.assertEqual(rc, 3, out)
            self.assertNotIn("land now", out)
            (sub / "a.txt").unlink()
            sub.rmdir()

        self.ledger.unlink(missing_ok=True)
        self.git("reset", "--hard", self.head, cwd=self.repo)
        fifo = self.repo / "sub"
        os.mkfifo(fifo)
        try:
            (self.repo / "app.txt").write_text("reviewed fifo\n", encoding="utf-8")
            rc, out = self.review("r-fifo")
            self.assertEqual(rc, 0, out)
            row = next(r for r in self.rows() if r["event"] == "review-round")
            self.assertNotIn("candidate_manifest_sha256", row)
        finally:
            fifo.unlink(missing_ok=True)
        self.git("commit", "-am", "tested", cwd=self.repo)
        rc, out = self.land()
        self.assertEqual(rc, 3, out)
        self.assertNotIn("land now", out)

    def test_ignored_dir_and_ignored_file_do_not_break_manifest_binding(self):
        (self.repo / ".gitignore").write_text("ignored_dir/\nignored.tmp\nignored.fifo\n", encoding="utf-8")
        self.git("add", ".gitignore", cwd=self.repo)
        self.git("commit", "-m", "add gitignore", cwd=self.repo)
        base = self.git("rev-parse", "HEAD", cwd=self.repo)
        self.git("update-ref", "refs/remotes/origin/main", base, cwd=self.repo)
        ign_dir = self.repo / "ignored_dir"
        ign_dir.mkdir()
        (ign_dir / "junk.txt").write_text("junk\n", encoding="utf-8")
        os.mkfifo(ign_dir / "nested.fifo")
        (self.repo / "ignored.tmp").write_text("temp\n", encoding="utf-8")
        os.mkfifo(self.repo / "ignored.fifo")
        if os.geteuid() != 0:
            os.chmod(ign_dir, 0)
        try:
            (self.repo / "app.txt").write_text("clean with ignored\n", encoding="utf-8")
            rc, out = self.orch(
                "review-round", "--repo-dir", self.repo, "--ref", "EX-936", "--run-id", "r-ignored",
                "--base", base, "--head", base, "--evidence", "checks:passed", "--result", "clean",
            )
            self.assertEqual(rc, 0, out)
            row = next(r for r in self.rows() if r["event"] == "review-round")
            self.assertTrue(manifest.valid_digest(row.get("candidate_manifest_sha256")))
            self.git("commit", "-am", "commit tracked edit", cwd=self.repo)
            rc, out = self.land("--base", base)
            self.assertEqual(rc, 0, out)
            self.assertIn("action: land now", out)
        finally:
            if os.geteuid() != 0:
                os.chmod(ign_dir, 0o755)
            (ign_dir / "nested.fifo").unlink(missing_ok=True)
            (ign_dir / "junk.txt").unlink(missing_ok=True)
            ign_dir.rmdir()
            (self.repo / "ignored.tmp").unlink(missing_ok=True)
            (self.repo / "ignored.fifo").unlink(missing_ok=True)

    def test_delta_only_chain_without_full_pass_cannot_reach_clean_or_land(self):
        (self.repo / "app.txt").write_text("step-1\n", encoding="utf-8")
        self.git("commit", "-am", "step-1", cwd=self.repo)
        h1 = self.git("rev-parse", "HEAD", cwd=self.repo)
        (self.repo / "app.txt").write_text("step-2\n", encoding="utf-8")
        self.git("commit", "-am", "step-2", cwd=self.repo)
        h2 = self.git("rev-parse", "HEAD", cwd=self.repo)

        injected = [
            {
                "event": "review-round",
                "repo": self.repo.name,
                "ref": "EX-936",
                "run_id": "d1",
                "role": "reviewer",
                "base": self.base,
                "head": h1,
                "delta_from": self.head,
                "dirty": False,
                "result": "clean",
                "evidence": ["checks:passed"],
                "exact_run": True,
                "ts": "2026-11-20T21:00:00+00:00",
            },
        ]
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in injected))
        rc, out = self.review("d2", "--delta-from", h1, head=h2)
        self.assertEqual(rc, 1, out)
        self.assertIn("record the review of", out)

        injected.append({**injected[0], "run_id": "d2", "head": h2, "delta_from": h1})
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in injected))
        rc, out = self.land("--base", self.base, "--head", h2)
        self.assertEqual(rc, 3, out)
        self.assertIn("hold landing", out)
        self.assertNotIn("land now", out)

        rc, out = self.review("full", head=h2)
        self.assertEqual(rc, 0, out)
        rc, out = self.land("--base", self.base, "--head", h2)
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_dir_replacing_tracked_file_with_fifo_fails_closed(self):
        self.git("reset", "--hard", self.head, cwd=self.repo)
        app_path = self.repo / "app.txt"
        app_path.unlink()
        app_path.mkdir()
        fifo = app_path / "hidden"
        os.mkfifo(fifo)
        (self.repo / "z").write_text("staged\n", encoding="utf-8")
        self.git("add", "z", cwd=self.repo)
        try:
            rc, out = self.review("r-dir-fifo")
            self.assertEqual(rc, 0, out)
            row = next(r for r in self.rows() if r["event"] == "review-round")
            self.assertTrue(row["dirty"])
            self.assertNotIn("candidate_manifest_sha256", row)
        finally:
            fifo.unlink(missing_ok=True)
            app_path.rmdir()
        self.git("commit", "-am", "tested", cwd=self.repo)
        rc, out = self.land("--base", self.base)
        self.assertEqual(rc, 3, out)
        self.assertNotIn("land now", out)

    def test_dir_replacing_tracked_file_with_ordinary_file_descends_cleanly(self):
        self.git("reset", "--hard", self.head, cwd=self.repo)
        app_path = self.repo / "app.txt"
        app_path.unlink()
        app_path.mkdir()
        nested = app_path / "a"
        nested.write_text("nested\n", encoding="utf-8")
        (self.repo / "z").write_text("staged\n", encoding="utf-8")
        self.git("add", "z", cwd=self.repo)

        scanned = []
        real_scandir = os.scandir

        def spy_scandir(path):
            scanned.append(os.fsencode(path))
            return real_scandir(path)

        with mock.patch.object(manifest.os, "scandir", side_effect=spy_scandir):
            entries = manifest.working_tree_entries(self.repo, self.base)
        self.assertIn(os.fsencode(app_path), scanned)
        self.assertIn((b"app.txt", manifest.DELETED_MODE, manifest.DELETED_DIGEST), entries)
        self.assertIn((b"app.txt/a", b"100644", manifest.hashlib.sha256(b"nested\n").digest()), entries)
        self.assertIn((b"z", b"100644", manifest.hashlib.sha256(b"staged\n").digest()), entries)

        rc, out = self.review("r-dir-ordinary")
        self.assertEqual(rc, 0, out)
        row = next(r for r in self.rows() if r["event"] == "review-round")
        self.assertTrue(manifest.valid_digest(row.get("candidate_manifest_sha256")))

        self.git("add", "-A", cwd=self.repo)
        self.git("commit", "-m", "exact tree with nested file", cwd=self.repo)
        rc, out = self.land("--base", self.base)
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_negated_file_under_parent_with_fifo_fails_closed(self):
        rules = (
            ("sub_star", "sub/*\n!sub/f\n"),
            ("star_neg_dir", "*\n!sub/\n!.gitignore\n!sub/f\n"),
        )
        for label, gitignore in rules:
            with self.subTest(rule=label):
                self.ledger.unlink(missing_ok=True)
                self.git("reset", "--hard", self.head, cwd=self.repo)
                (self.repo / ".gitignore").write_text(gitignore, encoding="utf-8")
                self.git("add", ".gitignore", cwd=self.repo)
                sub = self.repo / "sub"
                sub.mkdir(exist_ok=True)
                fifo = sub / "f"
                os.mkfifo(fifo)
                try:
                    (self.repo / "app.txt").write_text(f"edited-{label}\n", encoding="utf-8")
                    rc, out = self.review(f"r-{label}")
                    self.assertEqual(rc, 0, out)
                    row = next(r for r in self.rows() if r["event"] == "review-round")
                    self.assertTrue(row["dirty"])
                    self.assertNotIn("candidate_manifest_sha256", row)
                finally:
                    fifo.unlink(missing_ok=True)
                    sub.rmdir()
                self.git("commit", "-am", "tested", cwd=self.repo)
                rc, out = self.land("--base", self.base)
                self.assertEqual(rc, 3, out)
                self.assertNotIn("land now", out)

    def test_ignored_parent_dir_with_negated_child_prunes_cleanly(self):
        self.git("reset", "--hard", self.head, cwd=self.repo)
        (self.repo / ".gitignore").write_text("sub/\n!sub/f\n", encoding="utf-8")
        self.git("add", ".gitignore", cwd=self.repo)
        sub = self.repo / "sub"
        sub.mkdir()
        fifo = sub / "f"
        os.mkfifo(fifo)
        if os.geteuid() != 0:
            os.chmod(sub, 0)
        try:
            (self.repo / "app.txt").write_text("edited-ignored-parent\n", encoding="utf-8")
            rc, out = self.review("r-ignored-parent")
            self.assertEqual(rc, 0, out)
            row = next(r for r in self.rows() if r["event"] == "review-round")
            self.assertTrue(manifest.valid_digest(row.get("candidate_manifest_sha256")))
        finally:
            if os.geteuid() != 0:
                os.chmod(sub, 0o755)
            fifo.unlink(missing_ok=True)
            sub.rmdir()
        self.git("commit", "-am", "tested", cwd=self.repo)
        rc, out = self.land("--base", self.base)
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_git_trace_env_does_not_hold_dirty_review_capture(self):
        self.git("reset", "--hard", self.head, cwd=self.repo)
        (self.repo / "app.txt").write_text("traced edit\n", encoding="utf-8")
        with mock.patch.dict(os.environ, {"GIT_TRACE": "1"}):
            rc, out = self.review("r-git-trace")
        self.assertEqual(rc, 0, out)
        row = next(r for r in self.rows() if r["event"] == "review-round")
        self.assertTrue(manifest.valid_digest(row.get("candidate_manifest_sha256")))
        self.git("commit", "-am", "traced commit", cwd=self.repo)
        rc, out = self.land("--base", self.base)
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_leading_colon_dir_with_fifo_not_masked_by_non_colon_ignore_rule(self):
        for label, gitignore in (("sub_bare", "sub\n"), ("sub_slash", "sub/\n")):
            with self.subTest(rule=label):
                self.ledger.unlink(missing_ok=True)
                self.git("reset", "--hard", self.head, cwd=self.repo)
                (self.repo / ".gitignore").write_text(gitignore, encoding="utf-8")
                self.git("add", ".gitignore", cwd=self.repo)
                colon_dir = self.repo / ":sub"
                colon_dir.mkdir(exist_ok=True)
                fifo = colon_dir / "f"
                os.mkfifo(fifo)
                try:
                    (self.repo / "app.txt").write_text(f"edited-{label}\n", encoding="utf-8")
                    rc, out = self.review(f"r-colon-{label}")
                    self.assertEqual(rc, 0, out)
                    row = next(r for r in self.rows() if r["event"] == "review-round")
                    self.assertTrue(row["dirty"])
                    self.assertNotIn("candidate_manifest_sha256", row)
                finally:
                    fifo.unlink(missing_ok=True)
                    colon_dir.rmdir()
                self.git("commit", "-am", "tested", cwd=self.repo)
                rc, out = self.land("--base", self.base)
                self.assertEqual(rc, 3, out)
                self.assertNotIn("land now", out)

    def test_leading_colon_dir_truly_ignored_prunes_cleanly(self):
        self.git("reset", "--hard", self.head, cwd=self.repo)
        (self.repo / ".gitignore").write_text(":sub\n", encoding="utf-8")
        self.git("add", ".gitignore", cwd=self.repo)
        colon_dir = self.repo / ":sub"
        colon_dir.mkdir(exist_ok=True)
        fifo = colon_dir / "f"
        os.mkfifo(fifo)
        try:
            (self.repo / "app.txt").write_text("edited-colon-ignored\n", encoding="utf-8")
            rc, out = self.review("r-colon-ignored")
            self.assertEqual(rc, 0, out)
            row = next(r for r in self.rows() if r["event"] == "review-round")
            self.assertTrue(manifest.valid_digest(row.get("candidate_manifest_sha256")))
        finally:
            fifo.unlink(missing_ok=True)
            colon_dir.rmdir()
        self.git("commit", "-am", "tested", cwd=self.repo)
        rc, out = self.land("--base", self.base)
        self.assertEqual(rc, 0, out)
        self.assertIn("action: land now", out)

    def test_ignored_paths_handles_standard_and_negated_rules_and_rejects_ambiguous_output(self):
        (self.repo / ".gitignore").write_text(".venv/\nnode_modules/\nsub/*\n!sub/f\n", encoding="utf-8")
        for name in (".venv", "node_modules", "sub"):
            (self.repo / name).mkdir(exist_ok=True)
        self.assertEqual(
            manifest._ignored_paths(self.repo, [b".venv", b"node_modules", b"sub", b"sub/f"]),
            {b".venv", b"node_modules"},
        )
        fake = subprocess.CompletedProcess([], 0, stdout=b"sub\0", stderr=b"")
        with mock.patch.object(manifest.subprocess, "run", return_value=fake):
            with self.assertRaises(manifest.ManifestError):
                manifest._ignored_paths(self.repo, [b"sub"])
        fake_unexpected = subprocess.CompletedProcess([], 0, stdout=b"./other\0", stderr=b"")
        with mock.patch.object(manifest.subprocess, "run", return_value=fake_unexpected):
            with self.assertRaises(manifest.ManifestError):
                manifest._ignored_paths(self.repo, [b"sub"])
        fake_unterminated = subprocess.CompletedProcess([], 0, stdout=b"./sub", stderr=b"")
        with mock.patch.object(manifest.subprocess, "run", return_value=fake_unterminated):
            with self.assertRaises(manifest.ManifestError):
                manifest._ignored_paths(self.repo, [b"sub"])


class ManifestReceiptPolicyTests(ReceiptFixture, unittest.TestCase):
    def test_binding_preserves_scope_and_cross_family_requirements(self):
        (self.checkout / "index.txt").write_text("reviewed dirty\n", encoding="utf-8")
        self.record("same-family", self.head, reviewer="pool-c:engine-z@high")
        self.git("add", "-A")
        self.git("commit", "-m", "exact commit")
        committed = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", committed]
        self.assertIn("scope", self.land(rc=3))
        self.scope()
        self.assertIn("select --role reviewer", self.land(rc=3))
        self.git("reset", "--hard", self.head)
        (self.checkout / "index.txt").write_text("reviewed dirty\n", encoding="utf-8")
        self.record("cross-family", self.head)
        self.git("add", "-A")
        self.git("commit", "-m", "exact commit cross")
        committed2 = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", committed2]
        self.scope()
        out = self.land()
        self.assertIn("review receipt: cross-family", out)
        self.assertIn("action: land now", out)
