"""Parity tests for reviewed fix resolutions across delta chains and target merges."""

import json
import unittest

from tests._isolation import isolate_module
from tests.test_merge_resolutions import MergeFixture

setUpModule = isolate_module


class MergeResolutionsParity(MergeFixture, unittest.TestCase):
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
        available = ("--available", "pool-a:engine-a,pool-a:engine-z,pool-b:engine-b")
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
            available = ("--available", "pool-a:engine-a,pool-a:engine-z,pool-b:engine-b")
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
        available = ("--available", "pool-a:engine-a,pool-a:engine-z,pool-b:engine-b")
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
            self.assertIn("record a cross-family review", out)

    def test_land_check_optional_intermediate_delta_resolution_without_scope(self):
        def build_chain(policy_text):
            self.configure_target(policy_text)
            h1 = self.head
            (self.checkout / "feature.txt").write_text("fix regression\n", encoding="utf-8")
            self.git("add", "feature.txt")
            self.git("commit", "-qm", "fix regression")
            h2 = self.git("rev-parse", "HEAD")
            (self.checkout / "feature.txt").write_text("follow-up change\n", encoding="utf-8")
            self.git("commit", "-qam", "follow-up change")
            h3 = self.git("rev-parse", "HEAD")
            self.range = ["--base", self.base, "--head", h3]
            return h1, h2, h3

        def seed(h1, h2, h3, *, scope_heads=(), mutate_fix=None):
            self.ledger.write_text("", encoding="utf-8")
            for head in scope_heads:
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--head", head,
                         "--ref", self.ref, "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
            self.record("first-review", h1, "--finding-class", "regression-vs-base", result="findings")
            self.record("fix-review", h2, "--delta-from", h1, "--resolves", "first-review", result="clean")
            self.record("current-review", h3, "--delta-from", h2, result="clean")
            if mutate_fix is not None:
                rows = [json.loads(line) for line in self.ledger.read_text(encoding="utf-8").splitlines()]
                target = next(row for row in reversed(rows) if row.get("run_id") == "fix-review")
                mutate_fix(target)
                self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")

        h1, h2, h3 = build_chain("- Repo-name: example\n")
        with self.subTest(case="low-risk-no-scope-on-h2"):
            seed(h1, h2, h3)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="low-risk-scope-only-on-h2"):
            seed(h1, h2, h3, scope_heads=(h2,))
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="low-risk-implementer-fix-holds"):
            self.ledger.write_text("", encoding="utf-8")
            self.record("first-review", h1, "--finding-class", "regression-vs-base", result="findings")
            self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                     "--self", "--run-id", "fix-review")
            self.record("fix-review", h2, "--delta-from", h1, result="clean")
            rows = [json.loads(line) for line in self.ledger.read_text(encoding="utf-8").splitlines()]
            rows[-1]["resolves"] = ["first-review"]
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
            self.record("h2-inter", h2, "--delta-from", h1, "--finding-class", "follow-up", result="findings")
            self.record("current-review", h3, "--delta-from", h2, result="clean")
            held = self.land(risk="low", rc=3)
            self.assertIn("--resolves first-review", held)

        with self.subTest(case="low-risk-dirty-fix-holds"):
            seed(h1, h2, h3, mutate_fix=lambda row: row.__setitem__("dirty", True))
            self.assertIn("hold landing", self.land(risk="low", rc=3))

        h1, h2, h3 = build_chain('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        with self.subTest(case="low-risk-no-scope-under-high-risk-policy"):
            seed(h1, h2, h3)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="high-risk-no-scope"):
            seed(h1, h2, h3)
            self.assertIn("hold landing", self.land(risk="high", rc=3))

        with self.subTest(case="high-risk-scope-on-h1-h3-missing-h2"):
            seed(h1, h2, h3, scope_heads=(h1, h3))
            held = self.land(risk="high", rc=3)
            self.assertIn("hold landing", held)
            self.assertIn("--resolves first-review", held)

    def test_land_check_author_change_chain_with_optional_unscoped_head(self):
        def build_chain(policy_text):
            self.configure_target(policy_text)
            h1 = self.head
            (self.checkout / "feature.txt").write_text("fix regression\n", encoding="utf-8")
            self.git("add", "feature.txt")
            self.git("commit", "-qm", "fix regression")
            h2 = self.git("rev-parse", "HEAD")
            (self.checkout / "feature.txt").write_text("follow-up change\n", encoding="utf-8")
            self.git("commit", "-qam", "follow-up change")
            h3 = self.git("rev-parse", "HEAD")
            self.range = ["--base", self.base, "--head", h3]
            return h1, h2, h3

        def seed(h1, h2, h3, *, scope_h1=True, scope_h3=False, conflict_h2=False):
            self.ledger.write_text("", encoding="utf-8")
            if scope_h1:
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--head", h1,
                         "--ref", self.ref, "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")
            self.record("first-review", h1, "--finding-class", "regression-vs-base", result="findings")
            self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--head", h2,
                     "--ref", self.ref, "--author", "pool-b:engine-b@high", "--author-role", "implementer")
            if conflict_h2:
                rows = [json.loads(line) for line in self.ledger.read_text(encoding="utf-8").splitlines()]
                h2_scope = next(row for row in reversed(rows)
                                if row.get("event") == "implementation" and row.get("head") == h2)
                conflict = {**h2_scope, "repo": "former-example", "provider": "pool-a",
                            "model": "engine-a", "family": "a"}
                with self.ledger.open("a", encoding="utf-8") as handle:
                    handle.write(json.dumps(conflict) + "\n")
            self.record("fix-review", h2, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h1, "--resolves", "first-review", result="clean", reviewer=None)
            if scope_h3:
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--head", h3,
                         "--ref", self.ref, "--author", "pool-b:engine-b@high", "--author-role", "implementer")
            self.record("current-review", h3, "--implementer", "engine-b", "--reviewer", "pool-a:engine-a@high",
                        "--delta-from", h2, result="clean", reviewer=None)

        h1, h2, h3 = build_chain("- Repo-name: example\n")
        with self.subTest(case="low-risk-h3-no-scope"):
            seed(h1, h2, h3)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="low-risk-h3-with-scope"):
            seed(h1, h2, h3, scope_h3=True)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="low-risk-h1-and-h3-no-scope"):
            seed(h1, h2, h3, scope_h1=False)
            self.assertEqual("action: land now", self.land(risk="low").splitlines()[-1])

        with self.subTest(case="low-risk-conflicting-h2-scope-holds"):
            assets = self.root / "pools.yaml"
            assets.write_text("preferences: {review: {max_rounds: 12}, ledger: {repo_aliases: {former-example: example}}}\n",
                              encoding="utf-8")
            seed(h1, h2, h3, conflict_h2=True)
            held = self.land(risk="low", rc=3)
            self.assertIn("reconcile conflicting scope author receipts for the current range", held)

        h1, h2, h3 = build_chain('- Repo-name: example\n- Review-options: {"cross_family_high_risk": true}\n')
        with self.subTest(case="high-risk-h3-no-scope"):
            seed(h1, h2, h3)
            self.assertIn("hold landing", self.land(risk="high", rc=3))
