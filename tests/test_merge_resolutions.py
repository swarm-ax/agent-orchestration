"""Resolution policy for reviewed fixes across target merges."""

import json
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

    def test_merge_resolves_regression_and_design_gap(self):
        self.scope()
        old = self.head
        (self.checkout / "index.txt").write_text("fix regression or design gap\n")
        self.git("commit", "-qam", "fix")
        fixed = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=fixed)
        scopes = self.ledger.read_text()
        options = json.dumps({"block_followups_before_cap": False})
        self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=base)
        for target in ("regression", "design-gap"):
            with self.subTest(target=target, mode="clean"):
                self.ledger.write_text(scopes)
                self.record("finding", old, result=target)
                self.record("fix", fixed, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                            "--delta-from", old, "--resolves", "finding", result="clean", reviewer=None)
                self.record("resolution", merge, "--merge-from", f"{self.base}..{fixed}", base=base)
            with self.subTest(target=target, mode="follow-up-rejected"):
                self.ledger.write_text(scopes)
                self.record("finding", old, result=target)
                self.record("fix", fixed, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                            "--delta-from", old, "--finding-class", "follow-up", "--resolves", "finding",
                            result="findings", reviewer=None, rc=1)
                self.record("fix", fixed, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                            "--delta-from", old, "--finding-class", "follow-up", result="findings", reviewer=None)
                rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
                next(row for row in rows if row.get("run_id") == "fix")["resolves"] = ["finding"]
                self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
                output = self.record("resolution", merge, "--merge-from", f"{self.base}..{fixed}", base=base, rc=1)
                self.assertIn(f"--base {self.base} --head {fixed}", output)

    def test_merge_resolves_delta_chain(self):
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("step two\n")
        self.git("commit", "-qam", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        (self.checkout / "index.txt").write_text("step three\n")
        self.git("commit", "-qam", "step three")
        h3 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=h3)
        scopes = self.ledger.read_text()
        options = json.dumps({"block_followups_before_cap": False})
        self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=base)
        for case, r1_result, r1_class, r2_class, r3_result, r3_class in (
            ("clean-after-blocking-chain", "findings", "security", "security", "clean", None),
            ("followup-after-blocking-chain", "findings", "security", "security", "findings", "follow-up"),
            ("clean-after-followup-chain", "findings", "security", "follow-up", "clean", None),
            ("clean-regression-chain", "regression", None, "follow-up", "clean", None),
            ("clean-design-gap-chain", "design-gap", None, "follow-up", "clean", None),
        ):
            with self.subTest(case=case):
                self.ledger.write_text(scopes)
                r1_args = ("--finding-class", r1_class) if r1_class else ()
                self.record("r1", h1, *r1_args, result=r1_result)
                self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                            "--delta-from", h1, "--finding-class", r2_class, result="findings", reviewer=None)
                resolves = ("--resolves", "r1", "--resolves", "r2") if r2_class == "security" else ("--resolves", "r1",)
                r3_args = ("--finding-class", r3_class) if r3_class else ()
                self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                            "--delta-from", h2, *resolves, *r3_args, result=r3_result, reviewer=None)
                self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base)

    def test_merge_resolves_delta_chain_same_author_prefix(self):
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("step two\n")
        self.git("commit", "-qam", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        (self.checkout / "index.txt").write_text("step three\n")
        self.git("commit", "-qam", "step three")
        h3 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=h3)
        options = json.dumps({"block_followups_before_cap": False})
        self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=base)
        self.record("r1", h1, "--finding-class", "security", result="findings")
        self.record("r2", h2, "--delta-from", h1, "--finding-class", "follow-up", result="findings")
        self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", h2, "--resolves", "r1", result="clean", reviewer=None)
        self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base)

    def test_merge_fails_closed_on_invalid_chain(self):
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("step two\n")
        self.git("commit", "-qam", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        (self.checkout / "index.txt").write_text("step three\n")
        self.git("commit", "-qam", "step three")
        h3 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=h3)
        scopes = self.ledger.read_text()
        options = json.dumps({"block_followups_before_cap": False})
        self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=base)

        with self.subTest(case="unverified-root"):
            self.ledger.write_text(scopes)
            self.record("r1", h1, "--finding-class", "security", result="findings")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--finding-class", "security", result="findings", reviewer=None)
            self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, "--resolves", "r2", result="clean", reviewer=None)
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            rows = [row for row in rows if row.get("run_id") != "r1"]
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base, rc=1)

        with self.subTest(case="unqualified-intermediate-delta"):
            self.ledger.write_text(scopes)
            self.record("r1", h1, "--finding-class", "security", result="findings")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--finding-class", "follow-up", result="findings", reviewer=None)
            self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, "--resolves", "r1", result="clean", reviewer=None)
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            next(row for row in rows if row.get("run_id") == "r2")["role"] = "implementer"
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base, rc=1)

        with self.subTest(case="unrelated-target-injected"):
            self.ledger.write_text(scopes)
            self.git("checkout", "-q", "--detach", self.base)
            (self.checkout / "other.txt").write_text("unrelated branch\n")
            self.git("add", "other.txt")
            self.git("commit", "-qm", "unrelated")
            other = self.git("rev-parse", "HEAD")
            self.git("checkout", "-q", "--detach", merge)
            self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                     "--author", "pool-a:engine-a@high", "--author-role", "implementer")
            self.record("unrelated", other, "--finding-class", "security", result="findings")
            self.record("r1", h1, "--finding-class", "follow-up", result="findings")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--finding-class", "follow-up", result="findings", reviewer=None)
            self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, result="clean", reviewer=None)
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            rows = [row for row in rows if row.get("run_id") != "r1"]
            next(row for row in rows if row.get("run_id") == "r3")["resolves"] = ["unrelated"]
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base, rc=1)

        with self.subTest(case="unresolved-blocking-finding"):
            self.ledger.write_text(scopes)
            self.record("r1", h1, "--finding-class", "security", result="findings")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--finding-class", "security", result="findings", reviewer=None)
            self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, "--resolves", "r2", result="clean", reviewer=None)
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base, rc=1)

        with self.subTest(case="disqualified-intermediate-reviewer"):
            self.ledger.write_text(scopes)
            self.record("r1", h1, "--finding-class", "security", result="findings")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--finding-class", "follow-up", result="findings", reviewer=None)
            self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, "--resolves", "r1", result="clean", reviewer=None)
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            r2 = next(row for row in rows if row.get("run_id") == "r2")
            r2["model"] = "engine-b"
            r2["relation"] = "cross-family"
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base, rc=1)

        with self.subTest(case="non-equivalent-target-with-valid-root"):
            self.ledger.write_text(scopes)
            self.git("checkout", "-q", "--detach", self.base)
            (self.checkout / "other2.txt").write_text("unrelated branch two\n")
            self.git("add", "other2.txt")
            self.git("commit", "-qm", "unrelated two")
            other = self.git("rev-parse", "HEAD")
            self.git("checkout", "-q", "--detach", merge)
            self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                     "--author", "pool-a:engine-a@high", "--author-role", "implementer")
            self.record("unrelated", other, "--finding-class", "security", result="findings")
            self.record("r1", h1, "--finding-class", "follow-up", result="findings")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--finding-class", "follow-up", result="findings", reviewer=None)
            self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, result="clean", reviewer=None)
            rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
            next(row for row in rows if row.get("run_id") == "r3")["resolves"] = ["unrelated"]
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base, rc=1)

    def test_merge_rejects_unqualified_inherited_resolution_under_strict_policy(self):
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("step two\n")
        self.git("commit", "-qam", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        (self.checkout / "index.txt").write_text("step three\n")
        self.git("commit", "-qam", "step three")
        h3 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=h3)
        options = json.dumps({"cross_family_high_risk": "strict", "block_followups_before_cap": False})
        self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=base)
        available = ("--available", "pool-a:engine-a@high,pool-a:engine-z@high,pool-b:engine-b@high")
        self.record("r1", h1, "--finding-class", "security", result="findings")
        self.record("r2", h1, "--finding-class", "security", result="findings")
        self.record("r-same", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", h1, "--resolves", "r1", result="clean", reviewer=None)
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        same_row = next(row for row in rows if row.get("run_id") == "r-same")
        same_row["implementer"] = "engine-a"
        same_row["author_family"] = "family-a"
        same_row["model"] = "engine-z"
        same_row["reviewer_family"] = "family-a"
        same_row["relation"] = "same-family"
        self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
        self.record("r-inter", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", h1, "--finding-class", "follow-up", result="findings", reviewer=None)
        self.record("r-final", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", h2, "--resolves", "r2", result="clean", reviewer=None)
        self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", *available, base=base, rc=1)

    def test_merge_skips_historical_rangeless_receipt(self):
        self.scope()
        old = self.head
        (self.checkout / "index.txt").write_text("fix\n")
        self.git("commit", "-qam", "fix")
        fixed = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=fixed)
        legacy_row = {
            "event": "review-round", "repo": "example", "ref": self.ref, "run_id": "legacy",
            "role": "reviewer", "result": "findings", "evidence": ["checks:green"],
            "implementer": "engine-a", "author_family": "family-a",
            "model": "engine-b", "reviewer_family": "family-b", "relation": "cross-family",
        }
        with self.ledger.open("a", encoding="utf-8") as handle:
            handle.write(json.dumps(legacy_row) + "\n")
        self.record("finding", old, result="regression")
        self.record("fix", fixed, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", old, "--resolves", "finding", result="clean", reviewer=None)
        self.record("resolution", merge, "--merge-from", f"{self.base}..{fixed}", base=base)

    def test_merge_ignores_unrelated_delta_on_discarded_branch(self):
        self.scope()
        old = self.head
        (self.checkout / "index.txt").write_text("fix\n")
        self.git("commit", "-qam", "fix")
        fixed = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", self.base)
        (self.checkout / "discarded.txt").write_text("discarded one\n")
        self.git("add", "discarded.txt")
        self.git("commit", "-qm", "discarded one")
        d1 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        (self.checkout / "discarded.txt").write_text("discarded two\n")
        self.git("commit", "-qam", "discarded two")
        d2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", fixed)
        self.record("finding", old, result="regression")
        self.record("d1-review", d1, "--finding-class", "follow-up", result="findings")
        self.record("d2-review", d2, "--delta-from", d1, result="clean")
        self.record("fix", fixed, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", old, "--resolves", "finding", result="clean", reviewer=None)
        _, base, merge = self.merge_update(True, old_head=fixed)
        clone = self.root / "shallow-copy"
        self.git("branch", "-f", "keep-merge", merge)
        self.git("clone", "--quiet", "--no-local", "--branch", "keep-merge", "--single-branch",
                 str(self.checkout), str(clone))
        import subprocess
        for missing in (d1, d2):
            probe = subprocess.run(["git", "-C", str(clone), "cat-file", "-e", missing], capture_output=True)
            self.assertNotEqual(probe.returncode, 0)
        result = self.cli(
            "review-round", "--repo-dir", str(clone), "--ref", self.ref,
            "--run-id", "resolution", "--result", "clean", "--evidence", "checks:green",
            "--base", base, "--head", merge, "--merge-from", f"{self.base}..{fixed}",
            "--implementer", "engine-a", "--reviewer", "pool-b:engine-b@high",
        )
        self.assertIn("action: review complete", result)

    def test_merge_propagates_verified_resolution_across_final_author_change(self):
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("step two\n")
        self.git("commit", "-qam", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        (self.checkout / "index.txt").write_text("step three\n")
        self.git("commit", "-qam", "step three")
        h3 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        _, base, merge = self.merge_update(True, old_head=h3)
        self.record("r1", h1, result="regression")
        self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", h1, "--resolves", "r1", result="clean", reviewer=None)
        self.record("r3", h3, "--delta-from", h2, result="clean")
        self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base)

    def test_land_check_keeps_verified_resolution_across_delta_author_change(self):
        self.configure_target("- Repo-name: example\n")
        self.scope()
        h1 = self.head
        (self.checkout / "feature.txt").write_text("step two\n")
        self.git("add", "feature.txt")
        self.git("commit", "-qm", "step two")
        h2 = self.git("rev-parse", "HEAD")
        (self.checkout / "feature.txt").write_text("step three\n")
        self.git("commit", "-qam", "step three")
        h3 = self.git("rev-parse", "HEAD")
        base_scope = self.ledger.read_text()
        _, base, merge = self.merge_update(True, old_head=h3, scope=False)
        self.cli("scope", "--repo", str(self.checkout), "--base", base, "--head", merge, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
        merge_scope = self.ledger.read_text()[len(base_scope):]

        def seed_scopes(h2_author="pool-b:engine-b@high", h3_author="pool-b:engine-b@high", *, with_merge=False):
            self.ledger.write_text(base_scope)
            self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--head", h2, "--ref", self.ref,
                     "--author", h2_author, "--author-role", "implementer")
            self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--head", h3, "--ref", self.ref,
                     "--author", h3_author, "--author-role", "implementer")
            if with_merge:
                with self.ledger.open("a", encoding="utf-8") as handle:
                    handle.write(merge_scope)

        with self.subTest(case="pre-merge"):
            self.git("update-ref", "refs/remotes/origin/main", self.base)
            seed_scopes()
            self.range = ["--base", self.base, "--head", h3]
            self.record("root-regression", h1, result="regression")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--resolves", "root-regression", result="clean", reviewer=None)
            self.record("r3", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, result="clean", reviewer=None)
            self.assertIn("action: land now", self.land(risk="low"))

        with self.subTest(case="post-merge-second-finding-on-h2"):
            self.git("update-ref", "refs/remotes/origin/main", base)
            seed_scopes(with_merge=True)
            self.range = ["--base", base, "--head", merge]
            self.record("root-regression", h1, result="regression")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--resolves", "root-regression", result="clean", reviewer=None)
            self.record("h2-finding", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--finding-class", "security", result="findings", reviewer=None)
            self.record("r3-fix", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, "--resolves", "h2-finding", result="clean", reviewer=None)
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base)
            self.assertIn("action: land now", self.land(risk="low"))

        with self.subTest(case="post-merge-f4-new-final-author"):
            self.git("update-ref", "refs/remotes/origin/main", base)
            seed_scopes(h3_author="pool-a:engine-a@high", with_merge=True)
            self.range = ["--base", base, "--head", merge]
            self.record("root-regression", h1, result="regression")
            self.record("r2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--resolves", "root-regression", result="clean", reviewer=None)
            self.record("r3-new", h3, "--delta-from", h2, result="clean")
            self.record("resolution", merge, "--merge-from", f"{self.base}..{h3}", base=base)
            self.assertIn("action: land now", self.land(risk="low"))

        with self.subTest(case="strict-same-family-link-rejected"):
            self.git("update-ref", "refs/remotes/origin/main", self.base)
            seed_scopes(h2_author="pool-a:engine-a@high")
            self.range = ["--base", self.base, "--head", h3]
            options = json.dumps({"cross_family_high_risk": "strict"})
            self.advance_policy(f"- Repo-name: example\n- Review-options: {options}\n", base=self.base)
            available = ("--available", "pool-a:engine-a@high,pool-a:engine-z@high,pool-b:engine-b@high")
            self.record("root-regression", h1, result="regression")
            self.record("r2-bad", h2, "--implementer", "engine-a", "--reviewer", "pool-a:engine-z@high",
                        "--delta-from", h1, "--resolves", "root-regression", result="clean", reviewer=None)
            self.record("r2-inter", h2, "--delta-from", h1, "--finding-class", "follow-up", result="findings")
            self.record("r3-strict", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, result="clean", reviewer=None)
            out = self.cli(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref,
                "--base", self.base, "--head", h3, "--risk", "high", *available, rc=3,
            )
            self.assertIn("--resolves root-regression", out)

    def test_merge_ignores_dirty_receipt_pointing_to_discarded_branch(self):
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("fix\n")
        self.git("commit", "-qam", "fix")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-b:engine-b@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", self.base)
        (self.checkout / "discarded.txt").write_text("discarded one\n")
        self.git("add", "discarded.txt")
        self.git("commit", "-qm", "discarded one")
        d1 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        (self.checkout / "discarded.txt").write_text("discarded two\n")
        self.git("commit", "-qam", "discarded two")
        d2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", h2)
        self.record("finding", h1, result="regression")
        self.record("d1-review", d1, "--finding-class", "follow-up", result="findings")
        self.record("d2-review", d2, "--delta-from", d1, "--resolves", "d1-review", result="clean")
        self.record("fix", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", h1, "--resolves", "finding", result="clean", reviewer=None)
        self.record("dirty-h2", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                    "--delta-from", d2, "--dirty", result="clean", reviewer=None)
        _, base, merge = self.merge_update(True, old_head=h2)
        clone = self.root / "shallow-copy"
        self.git("branch", "-f", "keep-merge", merge)
        self.git("clone", "--quiet", "--no-local", "--branch", "keep-merge", "--single-branch",
                 str(self.checkout), str(clone))
        import subprocess
        for missing in (d1, d2):
            probe = subprocess.run(["git", "-C", str(clone), "cat-file", "-e", missing], capture_output=True)
            self.assertNotEqual(probe.returncode, 0)
        result = self.cli(
            "review-round", "--repo-dir", str(clone), "--ref", self.ref,
            "--run-id", "resolution", "--result", "clean", "--evidence", "checks:green",
            "--base", base, "--head", merge, "--merge-from", f"{self.base}..{h2}",
            "--implementer", "engine-a", "--reviewer", "pool-b:engine-b@high",
        )
        self.assertIn("action: review complete", result)

    def test_land_check_ignores_conflicting_scope_on_discarded_branch(self):
        self.configure_target("- Repo-name: example\n")
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("step two\n")
        self.git("commit", "-qam", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", self.base)
        (self.checkout / "discarded.txt").write_text("discarded\n")
        self.git("add", "discarded.txt")
        self.git("commit", "-qm", "discarded")
        d = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", h2)
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.record("r1", h1, result="clean")
        self.record("r2", h2, "--delta-from", h1, result="clean")
        self.record("r-discarded", d, result="clean")
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        assets = self.root / "pools.yaml"
        assets.write_text("preferences: {review: {max_rounds: 12}, ledger: {repo_aliases: {former-example: example}}}\n",
                          encoding="utf-8")
        self.range = ["--base", self.base, "--head", h2]

        def aliased_conflict(head):
            source = next(row for row in rows if row.get("event") == "implementation" and row.get("head") == head)
            return {**source, "repo": "former-example", "provider": "pool-b", "model": "engine-b", "family": "family-b"}

        with self.subTest(case="unrelated-discarded-branch"):
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in (*rows, aliased_conflict(d))))
            self.assertIn("action: land now", self.land(risk="high"))

        with self.subTest(case="contributing-range-still-holds"):
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in (*rows, aliased_conflict(h1))))
            out = self.land(risk="high", rc=3)
            self.assertIn("reconcile conflicting scope author receipts for the current range", out)

    def test_land_check_ignores_late_equivalent_review_with_conflicting_scope(self):
        self.configure_target("- Repo-name: example\n")
        self.scope()
        h1 = self.head
        (self.checkout / "index.txt").write_text("step two\n")
        self.git("commit", "-qam", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", h1)
        self.git("commit", "--amend", "-qm", "equivalent step one")
        e1 = self.git("rev-parse", "HEAD")
        self.assertNotEqual(e1, h1)
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", h2)
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        base_ledger = self.ledger.read_text()
        base_rows = [json.loads(line) for line in base_ledger.splitlines()]
        e1_source = next(row for row in base_rows if row.get("event") == "implementation" and row.get("head") == e1)
        e1_conflict = {**e1_source, "repo": "former-example", "provider": "pool-b",
                       "model": "engine-b", "family": "b"}
        assets = self.root / "pools.yaml"
        assets.write_text("preferences: {review: {max_rounds: 12}, ledger: {repo_aliases: {former-example: example}}}\n",
                          encoding="utf-8")
        self.range = ["--base", self.base, "--head", h2]

        def seed(order):
            self.ledger.write_text(base_ledger + json.dumps(e1_conflict) + "\n")
            for step in order:
                if step == "r1":
                    self.record("r1", h1, result="clean")
                elif step == "r2":
                    self.record("r2", h2, "--delta-from", h1, result="clean")
                else:
                    self.record("r-equiv", e1, result="clean")

        with self.subTest(case="late-equivalent-ignored"):
            seed(("r1", "r2", "r-equiv"))
            self.assertIn("action: land now", self.land(risk="high"))

        with self.subTest(case="timely-equivalent-still-holds"):
            seed(("r1", "r-equiv", "r2"))
            out = self.land(risk="high", rc=3)
            self.assertIn("reconcile conflicting scope author receipts for the current range", out)

    def test_land_check_ignores_disqualified_same_family_retry_past_equivalent(self):
        options = json.dumps({"cross_family_high_risk": "strict"})
        self.configure_target(f"- Repo-name: example\n- Review-options: {options}\n")
        self.scope()
        h1 = self.head
        (self.checkout / "feature.txt").write_text("step two\n")
        self.git("add", "feature.txt")
        self.git("commit", "-qm", "step two")
        h2 = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", h1)
        self.git("commit", "--amend", "-qm", "equivalent step one")
        e1 = self.git("rev-parse", "HEAD")
        self.assertNotEqual(e1, h1)
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine-a@high", "--author-role", "implementer")
        self.git("checkout", "-q", "--detach", h2)
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        base_ledger = self.ledger.read_text()
        base_rows = [json.loads(line) for line in base_ledger.splitlines()]
        e1_source = next(row for row in base_rows if row.get("event") == "implementation" and row.get("head") == e1)
        e1_conflict = {**e1_source, "repo": "former-example", "provider": "pool-b",
                       "model": "engine-b", "family": "b"}
        assets = self.root / "pools.yaml"
        assets.write_text("preferences: {review: {max_rounds: 12}, ledger: {repo_aliases: {former-example: example}}}\n",
                          encoding="utf-8")
        available = ("--available", "pool-a:engine-a@high,pool-a:engine-z@high,pool-b:engine-b@high")
        self.range = ["--base", self.base, "--head", h2]

        def seed(steps, *, conflict=True):
            content = base_ledger + (json.dumps(e1_conflict) + "\n" if conflict else "")
            self.ledger.write_text(content, encoding="utf-8")
            for step in steps:
                if step == "r1":
                    self.record("r1", h1, result="clean")
                elif step == "r2":
                    self.record("r2", h2, "--delta-from", h1, result="clean")
                elif step == "r-equiv":
                    self.record("r-equiv", e1, result="clean")
                elif step == "r2-same-family":
                    self.record("r2-same-family", h2, "--delta-from", h1,
                                result="clean", reviewer="pool-a:engine-z@high")
                elif step == "r2-cross-family":
                    self.record("r2-cross-family", h2, "--delta-from", h1, result="clean")

        with self.subTest(case="same-family-retry-leaves-cutoff"):
            seed(("r1", "r2", "r-equiv", "r2-same-family"))
            out = self.cli(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref,
                "--base", self.base, "--head", h2, "--risk", "high", *available,
            )
            self.assertIn("action: land now", out)
            self.assertIn("review receipt: cross-family; run r2;", out)

        with self.subTest(case="admissible-cross-family-retry-still-holds"):
            seed(("r1", "r2", "r-equiv", "r2-cross-family"))
            out = self.cli(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref,
                "--base", self.base, "--head", h2, "--risk", "high", *available, rc=3,
            )
            self.assertIn("reconcile conflicting scope author receipts for the current range", out)

        with self.subTest(case="only-same-family-retry-rejected"):
            seed(("r1", "r-equiv", "r2-same-family"), conflict=False)
            out = self.cli(
                "land-check", "--repo", str(self.checkout), "--ref", self.ref,
                "--base", self.base, "--head", h2, "--risk", "high", *available, rc=3,
            )
            self.assertIn("another family", out)
