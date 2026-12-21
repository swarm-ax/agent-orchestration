"""Relevant delta evidence requirements when resolving blocking findings across merges."""

import json
import shlex
import unittest

from tests._isolation import isolate_module
from tests.test_merge_update_226 import MergeFixture

setUpModule = isolate_module


class DeltaRelevantEvidence(MergeFixture, unittest.TestCase):
    def select_target(self, base, head):
        self.range = ["--base", base, "--head", head]
        self.cli(
            "scope", "--repo", str(self.checkout), "--base", base, "--head", head, "--ref", self.ref,
            "--author", "pool-a:engine-a@high", "--author-role", "orchestrator",
        )

    def full_command(self, base, head, *runs):
        args = [
            "orch.py", "review-round", "--repo-dir", str(self.checkout), "--repo", "example",
            "--ref", self.ref, "--base", base, "--head", head, "--catalog", str(self.catalog),
        ]
        resolves = "".join(f" --resolves {run}" for run in runs)
        return (
            shlex.join(args)
            + f' --from-report "$REVIEW_REPORT_FILE"{resolves}'
            ' --run-id "$REVIEW_RUN_ID" --evidence "$REVIEW_EVIDENCE"'
            ' --reviewer "$REVIEWER" --implementer "$IMPLEMENTER"'
        )

    def follow(self, command, run):
        report = self.root / f"{run}.md"
        report.write_text("VERDICT: clean\n", encoding="utf-8")
        values = {
            "$IMPLEMENTER": "engine-a",
            "$REVIEWER": "pool-b:engine-b@high",
            "$REVIEW_RESULT": "clean",
            "$REVIEW_EVIDENCE": "checks:green",
            "$REVIEW_REPORT_FILE": str(report),
            "$REVIEW_RUN_ID": run,
        }
        args = [values.get(arg, arg) for arg in shlex.split(command)[2:]]
        self.assertEqual("action: review complete", self.cli("review-round", *args).splitlines()[-1])

    def setup_pre_merge_finding(self, *, conflict=True, review_merge=True):
        self.scope()
        h1 = self.head
        self.record("finding", h1, "--finding-class", "security", result="findings")
        old, base, merge = self.merge_update(conflict)
        if review_merge:
            self.record("merge-review", merge, "--merge-from", f"{self.base}..{old}", base=base)
        return h1, base, merge

    def commit_change(self, base, message):
        self.git("commit", "-qm", message)
        head = self.git("rev-parse", "HEAD")
        self.select_target(base, head)
        return head

    def reset_to(self, commit, ledger_text):
        self.git("checkout", "-q", "--detach", commit)
        self.git("clean", "-qfd")
        self.ledger.write_text(ledger_text, encoding="utf-8")

    def assert_rejected_and_recovers(self, base, merge, head, *, delta_from=None, check_recovery=True):
        prior = delta_from or merge
        before = self.ledger.read_text()
        held = self.record("delta-attempt", head, "--delta-from", prior, "--resolves", "finding", base=base, rc=1)
        self.assertEqual(before, self.ledger.read_text())
        action = held.splitlines()[-1]
        self.assertIn("action: hold review;", action)
        self.assertIn("cannot resolve finding from this delta", action)
        expected_full = self.full_command(base, head, "finding")
        self.assertTrue(action.endswith(f"verify the fixes with a full review: {expected_full}"), action)
        if not check_recovery:
            return

        self.record("delta-only", head, "--delta-from", prior, base=base)
        land_action = self.land(risk="low", rc=3).splitlines()[-1]
        self.assertIn("action: hold landing;", land_action)
        self.assertTrue(land_action.endswith(f"verify the fixes with a full review: {expected_full}"), land_action)

        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        rows[-1]["resolves"] = ["finding"]
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
        legacy_action = self.land(risk="low", rc=3).splitlines()[-1]
        self.assertIn("action: hold landing;", legacy_action)
        self.assertTrue(legacy_action.endswith(f"verify the fixes with a full review: {expected_full}"), legacy_action)

        self.follow(expected_full, "full-recovery")
        self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_non_substantive_post_merge_deltas_cannot_resolve_pre_merge_finding(self):
        _, base, merge = self.setup_pre_merge_finding()
        saved_ledger = self.ledger.read_text()

        with self.subTest(kind="unrelated-file-edit"):
            self.reset_to(merge, saved_ledger)
            (self.checkout / "unrelated.txt").write_text("unrelated edit\n", encoding="utf-8")
            self.git("add", "unrelated.txt")
            head = self.commit_change(base, "unrelated edit after merge")
            self.assert_rejected_and_recovers(base, merge, head)

        with self.subTest(kind="whitespace-only-edit"):
            self.reset_to(merge, saved_ledger)
            original = (self.checkout / "index.txt").read_text(encoding="utf-8")
            (self.checkout / "index.txt").write_text("  " + original.rstrip("\n") + "   \n\n", encoding="utf-8")
            self.git("add", "index.txt")
            head = self.commit_change(base, "whitespace-only edit after merge")
            self.assert_rejected_and_recovers(base, merge, head, check_recovery=False)

        with self.subTest(kind="file-mode-only-edit"):
            self.reset_to(merge, saved_ledger)
            (self.checkout / "index.txt").chmod(0o755)
            self.git("add", "index.txt")
            head = self.commit_change(base, "chmod +x after merge")
            self.assert_rejected_and_recovers(base, merge, head, check_recovery=False)

    def test_add_then_revert_after_merge_cannot_resolve_pre_merge_finding(self):
        h1, base, merge = self.setup_pre_merge_finding(conflict=True)
        saved_ledger = self.ledger.read_text()

        with self.subTest(variant="edit-then-revert-equals-merge"):
            self.reset_to(merge, saved_ledger)
            merge_text = (self.checkout / "index.txt").read_text(encoding="utf-8")
            (self.checkout / "index.txt").write_text(merge_text + "temporary line\n", encoding="utf-8")
            self.git("add", "index.txt")
            c1 = self.commit_change(base, "temporary post-merge edit")
            self.record("c1-delta", c1, "--delta-from", merge, base=base)
            (self.checkout / "index.txt").write_text(merge_text, encoding="utf-8")
            self.git("add", "index.txt")
            head = self.commit_change(base, "revert temporary edit back to merge result")
            self.assert_rejected_and_recovers(base, merge, head, delta_from=c1)

        with self.subTest(variant="revert-merge-edit-back-to-finding-head"):
            self.reset_to(merge, saved_ledger)
            h1_content = self.git("show", f"{h1}:index.txt") + "\n"
            (self.checkout / "index.txt").write_text(h1_content, encoding="utf-8")
            self.git("add", "index.txt")
            head = self.commit_change(base, "revert conflict merge change back to H1")
            self.assert_rejected_and_recovers(base, merge, head, check_recovery=False)

        with self.subTest(variant="revert-upstream-file-added-in-merge"):
            self.reset_to(h1, saved_ledger.splitlines(keepends=True)[0] + saved_ledger.splitlines(keepends=True)[1])
            old, clean_base, clean_merge = self.merge_update(False, old_head=h1)
            self.record("merge-review-clean", clean_merge, "--merge-from", f"{self.base}..{old}", base=clean_base)
            upstream_file = next(self.checkout.glob("upstream-*.txt"))
            upstream_file.unlink()
            self.git("add", "-u")
            head = self.commit_change(clean_base, "revert upstream addition from merge")
            self.assert_rejected_and_recovers(clean_base, clean_merge, head, check_recovery=False)

    def test_delta_spanning_unreviewed_merge_cannot_resolve_pre_merge_finding(self):
        h1, base, merge = self.setup_pre_merge_finding(conflict=True, review_merge=False)
        (self.checkout / "index.txt").write_text("fix after unreviewed merge\n", encoding="utf-8")
        self.git("add", "index.txt")
        head = self.commit_change(base, "fix after unreviewed merge")

        before = self.ledger.read_text()
        held_old_base = self.record("span-old", head, "--delta-from", h1, "--resolves", "finding", base=self.base, rc=1)
        self.assertEqual(before, self.ledger.read_text())
        old_action = held_old_base.splitlines()[-1]
        self.assertIn("action: hold review;", old_action)
        self.assertIn(f"spans unreviewed merge {merge}", old_action)
        self.assertIn("cannot resolve finding from this delta", old_action)

        held_new_base = self.record("span-new", head, "--delta-from", h1, "--resolves", "finding", base=base, rc=1)
        self.assertEqual(before, self.ledger.read_text())
        self.assertIn("record a full review with", held_new_base.splitlines()[-1])

        self.record("full-recovery", head, base=base)
        self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_missing_merge_resolution_and_stale_land_check_recovery(self):
        h1, base, merge = self.setup_pre_merge_finding(conflict=True, review_merge=False)
        saved_no_merge_review = self.ledger.read_text()

        with self.subTest(case="missing-merge-resolution-before-unrelated-delta"):
            self.reset_to(merge, saved_no_merge_review)
            self.record("merge-plain", merge, base=base)
            (self.checkout / "unrelated.txt").write_text("unrelated edit\n", encoding="utf-8")
            self.git("add", "unrelated.txt")
            head = self.commit_change(base, "unrelated edit after unreviewed merge")

            before = self.ledger.read_text()
            held = self.record("delta-attempt", head, "--delta-from", merge, "--resolves", "finding", base=base, rc=1)
            self.assertEqual(before, self.ledger.read_text())
            action = held.splitlines()[-1]
            self.assertIn("action: hold review;", action)
            self.assertIn(f"--head {merge} --merge-from {self.base}..{h1}", action)
            merge_step, full_step = action.split("; then ")
            merge_cmd = merge_step.split("; record with ", 1)[1]
            full_cmd = full_step.split("with a full review: ", 1)[1]
            self.assertEqual(self.full_command(base, head, "finding"), full_cmd)
            self.follow(merge_cmd, "merge-review")
            self.follow(full_cmd, "full-review")
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="stale-land-check-unrelated-post-merge-commit"):
            self.reset_to(merge, saved_no_merge_review)
            self.record("merge-review", merge, "--merge-from", f"{self.base}..{h1}", base=base)
            (self.checkout / "unrelated.txt").write_text("unrelated edit\n", encoding="utf-8")
            self.git("add", "unrelated.txt")
            head = self.commit_change(base, "unrelated edit with no review yet")

            expected_full = self.full_command(base, head, "finding")
            action = self.land(risk="low", rc=3).splitlines()[-1]
            self.assertIn("action: hold landing;", action)
            self.assertNotIn(f"--delta-from {merge}", action)
            self.assertTrue(action.endswith(f"verify the fixes with a full review: {expected_full}"), action)
            self.follow(expected_full, "full-review")
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_ordinary_linear_non_empty_delta_passes_including_whitespace_fix(self):
        self.scope()
        h1 = self.head
        self.record("finding", h1, "--finding-class", "security", result="findings")
        original = (self.checkout / "index.txt").read_text(encoding="utf-8")
        (self.checkout / "index.txt").write_text("  " + original, encoding="utf-8")
        self.git("add", "index.txt")
        h2 = self.commit_change(self.base, "linear indentation fix")
        self.record("fix", h2, "--delta-from", h1, "--resolves", "finding")
        self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_post_merge_finding_and_nonblocking_controls(self):
        self.scope()
        old = self.head
        for kind in ("follow-up", "accepted-risk"):
            self.record(kind, old, "--finding-class", kind, result="findings")
        _, base, merge = self.merge_update(True)
        self.record("merge-review", merge, "--merge-from", f"{self.base}..{old}", base=base)
        self.record("post-finding", merge, "--finding-class", "security", base=base, result="findings")
        (self.checkout / "unrelated.txt").write_text("post-merge change\n", encoding="utf-8")
        self.git("add", "unrelated.txt")
        h2 = self.commit_change(base, "linear commit after post-merge finding")
        self.record("post-fix", h2, "--delta-from", merge, "--resolves", "post-finding",
                    "--resolves", "follow-up", "--resolves", "accepted-risk", base=base)
        self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_pre_merge_finding_resolved_by_full_review_or_verified_merge_plus_substantive_fix(self):
        h1, base, merge = self.setup_pre_merge_finding(conflict=True, review_merge=False)
        saved_no_merge_review = self.ledger.read_text()

        with self.subTest(route="full-review-with-merge-from"):
            self.reset_to(merge, saved_no_merge_review)
            self.record("merge-review", merge, "--merge-from", f"{self.base}..{h1}", base=base)
            (self.checkout / "unrelated.txt").write_text("unrelated edit\n", encoding="utf-8")
            self.git("add", "unrelated.txt")
            h2 = self.commit_change(base, "unrelated edit")
            self.record("full", h2, "--resolves", "finding", base=base)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(route="full-review-without-merge-from"):
            self.reset_to(merge, saved_no_merge_review)
            (self.checkout / "unrelated.txt").write_text("unrelated edit\n", encoding="utf-8")
            self.git("add", "unrelated.txt")
            h2 = self.commit_change(base, "unrelated edit")
            self.record("full", h2, base=base)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(route="verified-merge-plus-substantive-delta-fix"):
            self.reset_to(merge, saved_no_merge_review)
            self.record("merge-review", merge, "--merge-from", f"{self.base}..{h1}", base=base)
            (self.checkout / "index.txt").write_text("real fix after merge\n", encoding="utf-8")
            self.git("add", "index.txt")
            h2 = self.commit_change(base, "real fix after merge")
            self.record("fix", h2, "--delta-from", merge, "--resolves", "finding", base=base)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_descendant_merge_after_finding_requires_substantive_delta_or_full_review(self):
        self.scope()
        h1 = self.head
        self.record("finding", h1, "--finding-class", "security", result="findings")

        self.git("checkout", "-qb", "side-fix", h1)
        (self.checkout / "index.txt").write_text("fixed on side branch\n", encoding="utf-8")
        self.git("commit", "-qam", "side branch fix")

        self.git("checkout", "-q", "--detach", h1)
        self.git("commit", "--allow-empty", "-qm", "empty commit on main line")
        self.git("merge", "--no-ff", "-s", "ours", "-qm", "merge side-fix with ours", "side-fix")
        merge = self.git("rev-parse", "HEAD")
        self.select_target(self.base, merge)
        saved_unreviewed_merge = self.ledger.read_text()

        with self.subTest(case="post-merge-unrelated-delta-rejected"):
            self.reset_to(merge, saved_unreviewed_merge)
            self.record("merge-delta", merge, "--delta-from", h1)
            (self.checkout / "other.txt").write_text("unrelated file\n", encoding="utf-8")
            self.git("add", "other.txt")
            h2 = self.commit_change(self.base, "add unrelated file after descendant merge")

            before = self.ledger.read_text()
            held = self.record("delta-attempt", h2, "--delta-from", merge, "--resolves", "finding", rc=1)
            self.assertEqual(before, self.ledger.read_text())
            action = held.splitlines()[-1]
            expected_full = self.full_command(self.base, h2)
            self.assertIn("action: hold review;", action)
            self.assertIn("cannot resolve finding from this delta", action)
            self.assertTrue(action.endswith(f"verify the fixes with a full review: {expected_full}"), action)
            self.follow(expected_full, "full-recovery")
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="spanning-unreviewed-descendant-merge-rejected"):
            self.reset_to(merge, saved_unreviewed_merge)
            (self.checkout / "other.txt").write_text("unrelated file\n", encoding="utf-8")
            self.git("add", "other.txt")
            h2 = self.commit_change(self.base, "add unrelated file spanning unreviewed descendant merge")

            before = self.ledger.read_text()
            held = self.record("span-attempt", h2, "--delta-from", h1, "--resolves", "finding", rc=1)
            self.assertEqual(before, self.ledger.read_text())
            action = held.splitlines()[-1]
            expected_full = self.full_command(self.base, h2)
            self.assertIn("action: hold review;", action)
            self.assertIn(f"spans unreviewed merge {merge}", action)
            self.assertTrue(action.endswith(f"verify the fixes with a full review: {expected_full}"), action)
            self.follow(expected_full, "full-recovery-span")
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="substantive-fix-after-descendant-merge-passes"):
            self.reset_to(merge, saved_unreviewed_merge)
            self.record("merge-delta", merge, "--delta-from", h1)
            (self.checkout / "index.txt").write_text("real fix after descendant merge\n", encoding="utf-8")
            self.git("add", "index.txt")
            h2 = self.commit_change(self.base, "real fix after descendant merge")
            self.record("fix", h2, "--delta-from", merge, "--resolves", "finding")
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_latin1_whitespace_only_edit_after_merge_cannot_resolve_pre_merge_finding(self):
        (self.checkout / "index.txt").write_bytes(b"caf\xe9\n")
        self.git("commit", "-qam", "latin-1 content")
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.scope()
        h1 = self.head
        self.record("finding", h1, "--finding-class", "security", result="findings")
        saved_linear = self.ledger.read_text()

        with self.subTest(case="linear-latin1-whitespace-untouched"):
            self.reset_to(h1, saved_linear)
            (self.checkout / "index.txt").write_bytes(b"  caf\xe9\n")
            self.git("add", "index.txt")
            h2 = self.commit_change(self.base, "linear latin-1 whitespace edit")
            self.record("linear-fix", h2, "--delta-from", h1, "--resolves", "finding")
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="linear-latin1-nbsp-untouched"):
            self.reset_to(h1, saved_linear)
            (self.checkout / "index.txt").write_bytes(b"\xa0caf\xe9\n")
            self.git("add", "index.txt")
            h2 = self.commit_change(self.base, "linear latin-1 nbsp edit")
            self.record("linear-nbsp", h2, "--delta-from", h1, "--resolves", "finding")
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        self.reset_to(h1, saved_linear)
        old, base, merge = self.merge_update(False, old_head=h1)
        self.record("merge-review", merge, "--merge-from", f"{self.base}..{old}", base=base)
        saved_merged = self.ledger.read_text()

        with self.subTest(case="post-merge-latin1-whitespace-rejected"):
            self.reset_to(merge, saved_merged)
            (self.checkout / "index.txt").write_bytes(b"  caf\xe9\n")
            self.git("add", "index.txt")
            head = self.commit_change(base, "latin-1 leading spaces after merge")
            self.assert_rejected_and_recovers(base, merge, head, check_recovery=False)

        with self.subTest(case="post-merge-latin1-nbsp-rejected"):
            self.reset_to(merge, saved_merged)
            (self.checkout / "index.txt").write_bytes(b"\xa0caf\xe9\n")
            self.git("add", "index.txt")
            head = self.commit_change(base, "latin-1 nbsp after merge")
            self.assert_rejected_and_recovers(base, merge, head)

        with self.subTest(case="post-merge-latin1-nel-rejected"):
            self.reset_to(merge, saved_merged)
            (self.checkout / "index.txt").write_bytes(b"\x85caf\xe9\n")
            self.git("add", "index.txt")
            head = self.commit_change(base, "latin-1 nel after merge")
            self.assert_rejected_and_recovers(base, merge, head, check_recovery=False)

        with self.subTest(case="post-merge-latin1-to-utf8-same-text-rejected"):
            self.reset_to(merge, saved_merged)
            (self.checkout / "index.txt").write_bytes(b"caf\xc3\xa9\n")
            self.git("add", "index.txt")
            head = self.commit_change(base, "latin-1 to utf-8 same text after merge")
            self.assert_rejected_and_recovers(base, merge, head, check_recovery=False)

        with self.subTest(case="post-merge-latin1-substantive-fix-passes"):
            self.reset_to(merge, saved_merged)
            (self.checkout / "index.txt").write_bytes(b"caf\xe8\n")
            self.git("add", "index.txt")
            head = self.commit_change(base, "latin-1 substantive fix after merge")
            self.record("fix", head, "--delta-from", merge, "--resolves", "finding", base=base)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def run_pair_decoding_case(self, name, before_bytes, after_bytes, *, check_recovery):
        (self.checkout / "legacy.py").write_bytes(before_bytes)
        self.git("add", "legacy.py")
        self.git("commit", "-qm", f"{name} before")
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.scope()
        h1 = self.head
        self.record("finding", h1, "--finding-class", "security", result="findings")
        old, base, merge = self.merge_update(False, old_head=h1)
        self.record("merge-review", merge, "--merge-from", f"{self.base}..{old}", base=base)
        (self.checkout / "legacy.py").write_bytes(after_bytes)
        self.git("add", "legacy.py")
        head = self.commit_change(base, f"{name} after")
        self.assert_rejected_and_recovers(base, merge, head, check_recovery=check_recovery)

    def test_declared_latin1_valid_utf8_then_nbsp_after_merge_rejected(self):
        self.run_pair_decoding_case(
            "declared-latin1-valid-utf8-then-nbsp",
            b"# coding: latin-1\n# caf\xc3\xa9\nvalue = 0\n",
            b"# coding: latin-1\n# \xa0caf\xc3\xa9\nvalue = 0\n",
            check_recovery=True,
        )

    def test_utf8_to_latin1_same_text_after_merge_rejected(self):
        self.run_pair_decoding_case(
            "utf8-to-latin1-same-text",
            b"caf\xc3\xa9\n",
            b"caf\xe9\n",
            check_recovery=False,
        )
