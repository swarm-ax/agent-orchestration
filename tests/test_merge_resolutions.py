"""Resolution policy for reviewed fixes across target merges."""

import json
import shlex
import unittest

from tests._isolation import isolate_module
from tests.test_merge_update_226 import MergeFixture

setUpModule = isolate_module


class MergeResolutions(MergeFixture, unittest.TestCase):
    def test_merge_fix_parity(self):
        self.scope()
        old = self.head
        (self.checkout / "index.txt").write_text("fix before merging\n")
        self.git("commit", "-qam", "fix")
        fixed = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=fixed)
        scopes = self.ledger.read_text()
        full = (f'orch.py review-round --repo-dir {self.checkout} --ref {self.ref} --base {self.base} '
                f'--head {fixed} --implementer engine-b --catalog {self.catalog} --run-id "$REVIEW_RUN_ID" '
                '--reviewer "$REVIEWER" --from-report "$REVIEW_REPORT_FILE" --evidence "$REVIEW_EVIDENCE"')
        delta = (f'orch.py review-round --repo-dir {self.checkout} --repo example --ref {self.ref} '
                 f'--base {self.base} --head {fixed} --delta-from {old} --catalog {self.catalog} '
                 '--from-report "$REVIEW_REPORT_FILE" --resolves finding --run-id "$REVIEW_RUN_ID" '
                 '--evidence "$REVIEW_EVIDENCE" --reviewer "$REVIEWER" --implementer "$IMPLEMENTER"')
        for target, remaining, condition, retry in (
            ("security", "follow-up", "", None),
            ("data-loss", "accepted-risk", "", None),
            ("regression-vs-base", "follow-up", "", None),
            ("security", "other", "", None),
            ("security", "false-pass", "", full),
            ("security", "hang", "", full),
            ("security", "follow-up", "implementer", delta),
            ("data-loss", "follow-up", "blocked", full),
            (None, "follow-up", "", delta),
            ("security", "follow-up", "incomplete", delta),
        ):
            with self.subTest(target=target, remaining=remaining, condition=condition):
                self.ledger.write_text(scopes)
                options = json.dumps({"block_followups_before_cap": condition == "blocked"})
                self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=base)
                classes = ("--finding-class", target) if target else ()
                self.record("finding", old, *classes, result="findings")
                if condition == "implementer":
                    self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                             "--self", "--run-id", "fix")
                args = ("--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", old, "--finding-class", remaining)
                if condition != "incomplete":
                    self.record("fix", fixed, *args, "--resolves", "finding", result="findings",
                                reviewer=None, rc=int(bool(retry)))
                if retry:
                    self.record("fix", fixed, *args, result="findings", reviewer=None)
                    if condition != "incomplete":
                        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
                        rows[-1]["resolves"] = ["finding"]
                        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
                output = self.record("resolution", merge, "--merge-from", f"{self.base}..{fixed}",
                                     base=base, rc=int(bool(retry)))
                if retry:
                    self.assertTrue(output.strip().endswith(retry), output)

    def test_merge_only_cannot_resolve_findings(self):
        self.configure_target('- Repo-name: example\n- Review-options: {"block_followups_before_cap": true}\n')
        self.scope()
        old, base, merge = self.merge_update(False)
        for kind in ("security", "data-loss"):
            self.record(kind, old, "--finding-class", kind, result="findings")
            refused = self.record("merge", merge, "--merge-from", f"{self.base}..{old}",
                                  "--resolves", kind, base=base, rc=1)
            self.assertIn("record a full review with orch.py review-round", refused)
        self.record("merge", merge, "--merge-from", f"{self.base}..{old}", base=base)
        self.assertIn("hold landing", self.land(risk="low", rc=3))

        (self.root / "pools.yaml").write_text("preferences: {review: {block_followups_before_cap: false}}\n")
        self.base = base
        fixed = self.advance("fix both findings after merge")
        resolves = ("--delta-from", merge, "--resolves", "security", "--resolves", "data-loss")
        refused = self.record("fix", fixed, *resolves, "--finding-class", "follow-up", result="findings", rc=1)
        self.assertIn("block_followups_before_cap is enabled", refused)
        self.assertIn("hold landing", self.land(risk="low", rc=3))
        self.record("clean", fixed, *resolves)
        self.assertIn("action: land now", self.land(risk="low"))

    def _follow_review_command(self, command, run):
        report = self.root / f"{run}.md"
        report.write_text("VERDICT: clean\n")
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

    def test_nonblocking_merge_review_converges_to_land_now(self):
        self.scope()
        self.record("finding", self.head, "--finding-class", "security", result="findings")
        old, base, merge = self.merge_update(True)
        ledger_before = self.ledger.read_text()
        for kind in ("follow-up", "accepted-risk"):
            with self.subTest(kind=kind):
                self.ledger.write_text(ledger_before)
                recorded = self.record(
                    f"merge-{kind}", merge, "--merge-from", f"{self.base}..{old}",
                    "--finding-class", kind, base=base, result="findings",
                )
                self.assertIn("land-check", recorded.splitlines()[-1])
                held = self.land(risk="low", rc=3).splitlines()[-1]
                self.assertNotIn("--merge-from", held)
                self.assertIn(f"--base {base} --head {merge}", held)
                self.assertIn("--resolves finding", held)
                self._follow_review_command(held.split("with ", 1)[1], f"full-{kind}")
                self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

    def test_blocking_and_policy_blocked_merge_reviews_stay_rejected(self):
        self.scope()
        self.record("finding", self.head, "--finding-class", "security", result="findings")
        old, base, merge = self.merge_update(True)
        ledger_before = self.ledger.read_text()
        cases = (
            ("security", "findings", ("--finding-class", "security"), False),
            ("data-loss", "findings", ("--finding-class", "data-loss"), False),
            ("regression-vs-base", "findings", ("--finding-class", "regression-vs-base"), False),
            ("false-pass", "findings", ("--finding-class", "false-pass"), False),
            ("hang", "findings", ("--finding-class", "hang"), False),
            ("ci-fail", "findings", ("--finding-class", "ci-fail"), False),
            ("other", "findings", ("--finding-class", "other"), False),
            ("unclassified", "findings", (), False),
            ("mixed", "findings", ("--finding-class", "follow-up", "--finding-class", "security"), False),
            ("regression", "regression", (), False),
            ("design-gap", "design-gap", (), False),
            ("blocked-followup", "findings", ("--finding-class", "follow-up"), True),
        )
        for name, result, flags, block_followups in cases:
            with self.subTest(case=name):
                self.ledger.write_text(ledger_before)
                options = json.dumps({"block_followups_before_cap": block_followups})
                self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=base)
                self.record(f"merge-{name}", merge, "--merge-from", f"{self.base}..{old}",
                            *flags, base=base, result=result)
                held = self.land(risk="low", rc=3).splitlines()[-1]
                self.assertIn(f"--head {merge} --merge-from {self.base}..{old}", held)
                refused = self.record(f"full-{name}", merge, "--resolves", "finding", base=base, rc=1)
                self.assertIn("outside review", refused)

    def test_abandoned_branch_invalid_merge_resolution_does_not_hold_second_merge(self):
        self.scope()
        self.review("approved", "pool-b", "engine-b")
        old, base1, merge1 = self.merge_update(True)
        _, base2, auto_merge = self.merge_update(False, old_head=old, old_base=self.base, upstream="b-main-2")
        self.range = ["--base", base2, "--head", auto_merge]
        ledger_before = self.ledger.read_text()
        available = ("--available", "pool-a:engine-a,pool-a:engine-z,pool-b:engine-b")

        def mutate_review_row(run_id, transform):
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            target = next(row for row in reversed(rows)
                          if row.get("event") == "review-round" and row.get("run_id") == run_id)
            transform(target)
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))

        cases = (
            ("same-family", "pool-a:engine-z@high", None),
            ("missing-old-head", "pool-b:engine-b@high", lambda row: row.__setitem__("old_head", "f" * 40)),
            ("dirty-null", "pool-b:engine-b@high", lambda row: row.__setitem__("dirty", None)),
            ("dirty-missing", "pool-b:engine-b@high", lambda row: row.pop("dirty", None)),
        )
        for name, reviewer, mutate in cases:
            with self.subTest(case=name):
                self.ledger.write_text(ledger_before)
                run_id = f"abandoned-{name}"
                self.record(
                    run_id, merge1, "--merge-from", f"{self.base}..{old}",
                    "--finding-class", "follow-up", base=base1, result="findings", reviewer=reviewer,
                )
                if mutate is not None:
                    mutate_review_row(run_id, mutate)
                output = self.land(*available, risk="high")
                self.assertEqual("action: land now", output.splitlines()[-1], output)

        with self.subTest(case="valid-cross-family-control"):
            self.ledger.write_text(ledger_before)
            self.record(
                "abandoned-valid", merge1, "--merge-from", f"{self.base}..{old}",
                "--finding-class", "follow-up", base=base1, result="findings", reviewer="pool-b:engine-b@high",
            )
            held = self.land(*available, risk="high", rc=3).splitlines()[-1]
            self.assertIn(f"review the full range {base2}..{auto_merge} after reviewed merge {merge1}", held)

    def test_abandoned_branch_missing_scope_followup_resolution(self):
        self.scope()
        self.review("approved", "pool-b", "engine-b")
        old, base1, merge1 = self.merge_update(True)
        _, base2, auto_merge = self.merge_update(False, old_head=old, old_base=self.base, upstream="b-main-2")
        auto_range = ["--base", base2, "--head", auto_merge]
        available = ("--available", "pool-a:engine-a,pool-a:engine-z,pool-b:engine-b")

        all_rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        m1_scope_rows = [row for row in all_rows if row.get("event") == "implementation" and row.get("head") == merge1]
        self.assertEqual(len(m1_scope_rows), 1)
        ledger_with_scope = self.ledger.read_text()
        ledger_without_scope = "".join(
            json.dumps(row) + "\n" for row in all_rows
            if not (row.get("event") == "implementation" and row.get("head") == merge1)
        )

        def capture_review(run_id, reviewer):
            self.ledger.write_text(ledger_with_scope)
            self.record(
                run_id, merge1, "--merge-from", f"{self.base}..{old}",
                "--finding-class", "follow-up", base=base1, result="findings", reviewer=reviewer,
            )
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            review_row = next(row for row in reversed(rows)
                              if row.get("event") == "review-round" and row.get("run_id") == run_id)
            return self.ledger.read_text(), ledger_without_scope + json.dumps(review_row) + "\n"

        same_with_scope, same_without_scope = capture_review("abandoned-same-no-scope", "pool-a:engine-z@high")
        cross_with_scope, cross_without_scope = capture_review("abandoned-cross-no-scope", "pool-b:engine-b@high")

        # Cases 1 & 2: without scope receipt for M1, unverified follow-up rows must not hold B2..M2.
        self.range = auto_range
        for name, ledger_text in (("same-family-no-scope", same_without_scope),
                                  ("cross-family-no-scope", cross_without_scope)):
            with self.subTest(case=name):
                self.ledger.write_text(ledger_text)
                output = self.land(*available, risk="high")
                self.assertEqual("action: land now", output.splitlines()[-1], output)

        # Case 3: same-family control with scope receipt restored still lands (same-family rejected).
        with self.subTest(case="same-family-with-scope"):
            self.ledger.write_text(same_with_scope)
            output = self.land(*available, risk="high")
            self.assertEqual("action: land now", output.splitlines()[-1], output)

        # Case 4: cross-family control with scope receipt restored holds and demands full review.
        with self.subTest(case="cross-family-with-scope"):
            self.ledger.write_text(cross_with_scope)
            held = self.land(*available, risk="high", rc=3).splitlines()[-1]
            self.assertIn(f"review the full range {base2}..{auto_merge} after reviewed merge {merge1}", held)

        # Case 5: M1 itself evaluated as target without scope receipt stays held.
        self.git("update-ref", "refs/remotes/origin/main", base1)
        self.range = ["--base", base1, "--head", merge1]
        for name, ledger_text in (("target-m1-same-no-scope", same_without_scope),
                                  ("target-m1-cross-no-scope", cross_without_scope)):
            with self.subTest(case=name):
                self.ledger.write_text(ledger_text)
                output = self.land(*available, risk="high", rc=3)
                held = output.splitlines()[-1]
                self.assertIn("hold landing", held)
                self.assertTrue("merge-from" in held or "scope" in output, output)

    def test_current_merge_invalid_evidence_stays_rejected(self):
        self.scope()
        self.record("finding", self.head, "--finding-class", "security", result="findings")
        old, base, merge = self.merge_update(True)
        ledger_before = self.ledger.read_text()

        cases = (
            ("dirty-null", lambda row: row.__setitem__("dirty", None), "malformed review round"),
            ("dirty-missing", lambda row: row.pop("dirty", None), "malformed review round"),
            ("dirty-true", lambda row: row.__setitem__("dirty", True), "outside review"),
            ("missing-old-head", lambda row: row.__setitem__("old_head", "f" * 40), "outside review"),
        )
        from tests._orch_test_support import orch
        merge_review = orch._sibling_module("orch_merge_review")
        options = orch._review_options({}, {})
        for name, mutate, expected_error in cases:
            with self.subTest(case=name):
                self.ledger.write_text(ledger_before)
                run_id = f"merge-{name}"
                self.record(
                    run_id, merge, "--merge-from", f"{self.base}..{old}",
                    "--finding-class", "follow-up", base=base, result="findings",
                )
                rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
                target = next(row for row in reversed(rows)
                              if row.get("event") == "review-round" and row.get("run_id") == run_id)
                self.assertTrue(merge_review._merge_evidence_ok(orch, target, options))
                mutate(target)
                if name != "missing-old-head":
                    self.assertFalse(merge_review._merge_evidence_ok(orch, target, options))
                self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
                held = self.land(risk="low", rc=3).splitlines()[-1]
                self.assertIn("hold landing", held)
                self.assertNotIn("action: land now", held)
                refused = self.record(f"full-{name}", merge, "--resolves", "finding", base=base, rc=1)
                self.assertIn(expected_error, refused)
