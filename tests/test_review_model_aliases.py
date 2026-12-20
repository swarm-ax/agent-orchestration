"""Reviewer model identity, verbatim receipts, and legacy norm() fallback."""

import json
import os
import unittest
from pathlib import Path
from unittest import mock

from tests._isolation import isolate_module
from tests._orch_test_support import orch
from tests.test_land_receipts import ReceiptFixture, _Args

setUpModule = isolate_module


class ReviewModelAliases(ReceiptFixture, unittest.TestCase):
    def add_models(self, *entries):
        fixture = self.catalog.read_text()
        self.catalog = self.root / "review-models.yaml"
        lines = []
        for entry in entries:
            if isinstance(entry, dict):
                lines.append(f"  - id: {entry['id']}\n")
                lines.append(f"    name: {entry.get('name', entry['id'])!r}\n")
                lines.append(f"    family: {entry['family']}\n")
                if entry.get("provider"):
                    lines.append(f"    provider: {entry['provider']}\n")
                if entry.get("aliases"):
                    lines.append(f"    aliases: {json.dumps(entry['aliases'])}\n")
            else:
                model, family = entry
                lines.append(f"  - id: {model}\n    name: {model!r}\n    family: {family}\n")
            lines.append("    rating: rated\n    cost: normal\n    scores: {high: 80}\n")
        self.catalog.write_text(fixture + "".join(lines))

    def review_as(self, implementer, reviewer, *, rc=0, run_id="cross"):
        return self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref, *self.range,
                        "--result", "clean", "--evidence", "checks:green", "--run-id", run_id,
                        "--implementer", implementer, "--reviewer", f"pool-b:{reviewer}@high", rc=rc)

    def _setup_attested_repo(self, signal="status:independent"):
        ref = "forge.example/team/example#7"
        self.ref = ref
        self.policy.write_text(f"- Repo-name: example\n- Review-signal: {signal}\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "policy")
        self.base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        (self.checkout / "change.txt").write_text("change\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "change")
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.git("remote", "set-url", "origin", "git@forge.example:team/example.git")
        return signal, ref

    def _run_attested_land(self, ref, attestation_path, forge_path, receipt_path):
        args = _Args(repo=str(self.checkout), ref=ref, target=ref, risk="low", forge_state=str(forge_path),
                     attestation=str(attestation_path), write_receipt=str(receipt_path), receipt=None,
                     operation=None, adapter=None, merge_method=None, base=None, head=None, now=None,
                     available=None, full=False, repo_name=None, clear_followup=None, entry=None,
                     catalog=str(self.catalog), assets=self.env["AGENT_ORCHESTRATION_ASSETS"],
                     ledger=str(self.ledger))
        with mock.patch.dict(os.environ, self.env):
            return orch.land_check_cmd(args)

    def test_unknown_tagged_reviewer_is_rejected(self):
        self.add_models(("coder-b:latest", "family-b"))
        self.scope()
        self.assertIn("model required", self.review_as("engine-a", "engine-a:latest", rc=1))
        self.assertNotIn('"event":"review-round"', self.ledger.read_text())

    def test_distinct_models_preserve_base_review_landing_and_selection(self):
        pairs = (
            (("qwen3-coder:latest", "qwen"), ("gpt-oss:latest", "openai")),
            (("llama-4", "llama"), ("mistral-4", "mistral")),
            (("routed-author", "family-a"), ("vendor/routed-reviewer:stable", "family-b")),
        )
        self.add_models(*(entry for pair in pairs for entry in pair))
        for (author, author_family), (reviewer, reviewer_family) in pairs:
            self.ledger.unlink(missing_ok=True)
            self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                     "--author", f"pool-a:{author}@high", "--author-role", "implementer")

            with self.subTest(author=author, command="review-round"):
                self.assertTrue(self.review_as(author, reviewer).endswith("action: review complete\n"))

            rows = [row for line in self.ledger.read_text().splitlines()
                    if (row := json.loads(line)).get("event") != "review-round"]
            rows.append({"event": "review-round", "repo": "example", "ref": self.ref, "run_id": "historical",
                         "role": "reviewer", "base": self.base, "head": self.head, "dirty": False,
                         "provider": "pool-b", "model": reviewer, "family": reviewer_family, "effort": "high",
                         "implementer": author, "author_family": author_family, "relation": "cross-family",
                         "evidence": ["checks:green"], "result": "clean"})
            self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
            with self.subTest(author=author, command="land-check"):
                self.assertTrue(self.land(risk="low").endswith("action: land now\n"))
            with self.subTest(author=author, command="select"):
                out = self.cli("select", "--role", "reviewer", "--risk", "high", "--complexity", "standard",
                               "--implementer", author, "--available", f"pool-a:{author},pool-b:{reviewer}")
                route = ":" if ":" in reviewer else "/"
                self.assertIn(f"action: dispatch reviewer pool-b{route}{reviewer} @ high", out)

    def test_whole_identity_and_declared_namespace_only(self):
        first = {"id": "engine-6.2", "aliases": ["engine", "shared"], "family": "family-a", "provider": "host"}
        second = {"id": "other:latest", "aliases": ["shared"], "family": "family-b"}
        underscore = {"id": "qwen2_5-coder", "name": "Qwen 2.5 Coder", "family": "qwen"}
        routed = {"id": "vendor/qwen:latest", "name": "Qwen Local", "family": "qwen"}
        catalog = {"models": [first, second, underscore, routed]}
        resolve = orch._sibling_module("orch_review_models").resolve_review_model
        for name in ("ENGINE-6.2", "engine-6-2", "Engine", "HOST:engine-6-2", "family-a/engine",
                     "qwen2_5-coder", "vendor/qwen:latest"):
            with self.subTest(name=name):
                self.assertIsNotNone(resolve(catalog, name))
        for name in ("unknown/engine", "unknown:other:latest", "host/family-a/engine", ":engine",
                     "engine-6.2-latest", "engine-6_2", "shared", "qwen2-5-coder", "Qwen Local",
                     "vendor-qwen-latest"):
            with self.subTest(name=name):
                self.assertIsNone(resolve(catalog, name))
        self.assertIs(resolve(catalog, "qwen2-5-coder", accept_norm=True), underscore)
        self.assertIs(resolve(catalog, "vendor-qwen-latest", accept_norm=True), routed)
        ambiguous = {"models": [underscore, {"id": "qwen2.5-coder", "family": "qwen"}]}
        self.assertIsNone(resolve(ambiguous, "qwen2-5-coder", accept_norm=True))
        ambiguous_plus = {"models": [underscore, {"id": "qwen2+5-coder", "family": "qwen"}]}
        self.assertIsNone(resolve(ambiguous_plus, "qwen2-5-coder", accept_norm=True))
        dashed = {"id": "qwen2-5-coder", "family": "other"}
        rank0_collision = {"models": [underscore, dashed]}
        self.assertIsNone(resolve(rank0_collision, "qwen2-5-coder", accept_norm=True))
        self.assertIs(resolve(rank0_collision, "qwen2_5-coder", accept_norm=True), underscore)
        self.assertIs(resolve(rank0_collision, "qwen2-5-coder"), dashed)
        xy = {"id": "x_y", "family": "family-a"}
        x_plus_y = {"id": "x+y", "family": "family-b"}
        z_alias = {"id": "z", "aliases": ["x-y"], "family": "family-c"}
        rank1_collision = {"models": [xy, x_plus_y, z_alias]}
        self.assertIsNone(resolve(rank1_collision, "x-y", accept_norm=True))
        self.assertIs(resolve(rank1_collision, "x-y"), z_alias)
        self.assertIsNone(resolve({"models": [xy, z_alias]}, "x-y", accept_norm=True))
        models_mod = orch._sibling_module("orch_review_models")
        self.assertIsNone(models_mod.receipt_model(
            orch, rank0_collision, {"event": "implementation", "model": "qwen2-5-coder", "family": "other",
                                    "provider": "pool-a", "effort": "high"}))
        self.assertIsNone(models_mod.receipt_model(
            orch, rank1_collision, {"event": "implementation", "model": "x-y", "family": "family-c",
                                    "provider": "pool-a", "effort": "high"}))
        self.assertIsNone(models_mod.receipt_author_model(orch, rank0_collision, "qwen2-5-coder"))
        self.assertIsNone(models_mod.receipt_author_model(orch, rank0_collision, "pool-a:qwen2-5-coder@high"))

    def test_receipt_author_rejects_nested_and_suffix_stripped_norm_collisions(self):
        models_mod = orch._sibling_module("orch_review_models")
        dashed = {"id": "qwen2-5-coder", "family": "other"}
        underscore = {"id": "qwen2_5-coder", "family": "other"}
        colliding = {"models": [underscore, dashed]}
        unambiguous = {"models": [dashed]}
        for candidate in (
            "vendor/qwen2-5-coder",
            "vendor/region/qwen2-5-coder",
            "qwen2-5-coder-latest",
            "qwen2-5-coder-20260101",
            "vendor/region/qwen2-5-coder-latest@high",
        ):
            with self.subTest(candidate=candidate):
                row = {"event": "implementation", "model": candidate, "family": "other",
                       "provider": "pool-a", "effort": "high"}
                self.assertIsNone(models_mod.receipt_author_model(orch, colliding, candidate))
                self.assertIsNone(models_mod.receipt_model(orch, colliding, row))
                self.assertIs(models_mod.receipt_author_model(orch, unambiguous, candidate), dashed)
                if "@" not in candidate:
                    self.assertIs(models_mod.receipt_model(orch, unambiguous, row), dashed)

    def test_receipt_author_respects_resolver_priority_order(self):
        from tests.test_behaviour import INPUTS

        models_mod = orch._sibling_module("orch_review_models")
        base_text = (INPUTS / "catalog.yaml").read_text()
        signal, ref = self._setup_attested_repo()
        self.policy.write_text(
            f'- Repo-name: example\n'
            f'- Review-signal: {signal}\n'
            f'- Review-options: {{"cross_family_high_risk": true}}\n'
        )
        self.git("add", "-A")
        self.git("commit", "-qm", "policy-priority")
        repo_base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", repo_base)
        cases = (
            ("latest-suffix", "vendor/region/qwen2-5-coder-latest", "qwen2-5-coder-latest"),
            ("nested-prefix", "mirror/region/qwen2-5-coder", "region/qwen2-5-coder"),
        )
        for label, historical_id, unique_id in cases:
            with self.subTest(case=label):
                unique_entry = {"id": unique_id, "family": "other"}
                underscore_entry = {"id": "qwen2_5-coder", "family": "other"}
                dashed_entry = {"id": "qwen2-5-coder", "family": "other"}
                later_catalog = {"models": [unique_entry, underscore_entry, dashed_entry]}
                row = {"event": "implementation", "model": historical_id, "family": "other",
                       "provider": "pool-a", "effort": "high"}
                self.assertIs(models_mod.receipt_author_model(orch, later_catalog, historical_id), unique_entry)
                self.assertIs(models_mod.receipt_model(orch, later_catalog, row), unique_entry)

                self.git("checkout", "-q", "-B", f"branch-{label}", repo_base)
                self.git("update-ref", "refs/remotes/origin/main", repo_base)
                (self.checkout / f"change-{label}.txt").write_text(f"{label}\n")
                self.git("add", "-A")
                self.git("commit", "-qm", f"change-{label}")
                self.base = repo_base
                self.head = self.git("rev-parse", "HEAD")
                self.range = ["--base", self.base, "--head", self.head]

                initial_cat = self.root / f"initial-{label}.yaml"
                initial_cat.write_text(base_text)
                self.catalog = initial_cat
                self.add_models({"id": unique_id, "family": "other", "aliases": [historical_id]})
                initial_cat = self.catalog

                later_cat = self.root / f"later-{label}.yaml"
                later_cat.write_text(base_text)
                self.catalog = later_cat
                self.add_models(unique_entry, underscore_entry, dashed_entry)
                later_cat = self.catalog

                self.ledger.unlink(missing_ok=True)
                self.catalog = initial_cat
                self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                         "--ref", ref, "--role", "implementer", "--complexity", "standard", "--risk", "high",
                         "--provider", "pool-a", "--model", unique_id, "--effort", "high",
                         "--requested", f"pool-a:{unique_id}@high", "--effective", f"pool-a:{unique_id}@high")
                self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                         "--ref", ref, "--role", "reviewer", "--complexity", "standard", "--risk", "high",
                         "--provider", "pool-b", "--model", "engine-b", "--effort", "high",
                         "--requested", "pool-b:engine-b@high", "--effective", "pool-b:engine-b@high")
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", ref,
                         "--author", f"pool-a:{historical_id}@high", "--author-role", "implementer")
                rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
                rows[-1]["model"] = historical_id
                self.ledger.write_text("".join(json.dumps(item) + "\n" for item in rows))

                self.catalog = later_cat
                self.review_as(unique_id, "engine-b", run_id=f"run-{label}")
                attestation = self.root / f"signal-prio-{label}.json"
                forge = self.root / f"forge-prio-{label}.json"
                receipt = self.root / f"receipt-prio-{label}.json"
                receipt.unlink(missing_ok=True)
                attestation.write_text(json.dumps(dict(
                    signal=signal, run_id=f"run-{label}", author_run_id=f"run-{label}", provider="pool-b",
                    model="engine-b", head=self.head, posted_by="reviewer", target=ref)))
                forge.write_text(json.dumps(dict(
                    repo="forge.example/team/example", target=ref, base=self.base, base_ref="main", head=self.head)))
                args = _Args(repo=str(self.checkout), ref=ref, target=ref, risk="high", forge_state=str(forge),
                             attestation=str(attestation), write_receipt=str(receipt), receipt=None,
                             operation=None, adapter=None, merge_method=None, base=None, head=None, now=None,
                             available=None, full=False, repo_name=None, clear_followup=None, entry=None,
                             catalog=str(self.catalog), assets=self.env["AGENT_ORCHESTRATION_ASSETS"],
                             ledger=str(self.ledger))
                with mock.patch.dict(os.environ, self.env):
                    self.assertEqual(orch.land_check_cmd(args), 0)
                self.assertTrue(receipt.exists())
                receipt_data = json.loads(receipt.read_text())
                self.assertEqual(receipt_data["decision"], "land")
                self.assertEqual(receipt_data["head"], self.head)
                self.assertEqual(receipt_data["target"], ref)

                self.git("checkout", "-q", "-B", f"main-{label}", repo_base)
                (self.checkout / f"upstream-{label}.txt").write_text("upstream\n")
                self.git("add", "-A")
                self.git("commit", "-qm", f"upstream-{label}")
                new_base = self.git("rev-parse", "HEAD")
                self.git("update-ref", "refs/remotes/origin/main", new_base)
                self.git("checkout", "-q", "-B", f"rebased-{label}", new_base)
                self.git("cherry-pick", self.head)
                new_head = self.git("rev-parse", "HEAD")
                self.catalog = initial_cat
                self.cli("scope", "--repo", str(self.checkout), "--base", new_base, "--ref", ref,
                         "--author", f"pool-a:{historical_id}@high", "--author-role", "implementer")
                rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
                rows[-1]["model"] = historical_id
                self.ledger.write_text("".join(json.dumps(item) + "\n" for item in rows))

                self.catalog = later_cat
                rebase_out = self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", ref,
                                      "--base", new_base, "--head", new_head,
                                      "--rebase-from", f"{self.base}..{self.head}",
                                      "--result", "clean", "--evidence", "checks:green",
                                      "--run-id", f"rebase-{label}", "--implementer", unique_id,
                                      "--reviewer", "pool-b:engine-b@high", rc=0)
                self.assertIn("action: review complete", rebase_out)
                rebase_rows = [json.loads(line) for line in self.ledger.read_text().splitlines()
                               if json.loads(line).get("event") == "review-round"
                               and json.loads(line).get("run_id") == f"rebase-{label}"]
                self.assertEqual(len(rebase_rows), 1)
                self.assertEqual(rebase_rows[0].get("scope"), "range-diff")
                self.assertEqual(rebase_rows[0].get("old_base"), self.base)
                self.assertEqual(rebase_rows[0].get("old_head"), self.head)

    def test_space_after_prefix_keeps_ambiguous_match_closed(self):
        from tests.test_behaviour import INPUTS

        models_mod = orch._sibling_module("orch_review_models")
        historical_id = "vendor: qwen2_5-coder"
        underscore_entry = {"id": "qwen2_5-coder", "family": "other"}
        dashed_entry = {"id": "qwen2-5-coder", "family": "other"}
        colliding = {"models": [underscore_entry, dashed_entry]}
        row = {"event": "implementation", "model": historical_id, "family": "other",
               "provider": "pool-a", "effort": "high"}
        self.assertIsNone(models_mod.receipt_author_model(orch, colliding, historical_id))
        self.assertIsNone(models_mod.receipt_model(orch, colliding, row))

        signal, ref = self._setup_attested_repo()
        self.policy.write_text(
            f'- Repo-name: example\n'
            f'- Review-signal: {signal}\n'
            f'- Review-options: {{"cross_family_high_risk": true}}\n'
        )
        self.git("add", "-A")
        self.git("commit", "-qm", "policy-space")
        self.base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        (self.checkout / "change-space.txt").write_text("space\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "change-space")
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]

        base_text = (INPUTS / "catalog.yaml").read_text()
        later_cat = self.root / "later-space.yaml"
        later_cat.write_text(base_text)
        self.catalog = later_cat
        self.add_models(underscore_entry, dashed_entry)
        later_cat = self.catalog

        self.ledger.unlink(missing_ok=True)
        self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                 "--ref", ref, "--role", "implementer", "--complexity", "standard", "--risk", "high",
                 "--provider", "pool-a", "--model", "qwen2_5-coder", "--effort", "high",
                 "--requested", "pool-a:qwen2_5-coder@high", "--effective", "pool-a:qwen2_5-coder@high")
        self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                 "--ref", ref, "--role", "reviewer", "--complexity", "standard", "--risk", "high",
                 "--provider", "pool-b", "--model", "engine-b", "--effort", "high",
                 "--requested", "pool-b:engine-b@high", "--effective", "pool-b:engine-b@high")
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", ref,
                 "--author", "pool-a:qwen2_5-coder@high", "--author-role", "implementer")
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        rows[-1]["model"] = historical_id
        self.ledger.write_text("".join(json.dumps(item) + "\n" for item in rows))

        self.review_as("qwen2_5-coder", "engine-b", run_id="run-space")
        attestation = self.root / "signal-space.json"
        forge = self.root / "forge-space.json"
        receipt = self.root / "receipt-space.json"
        receipt.unlink(missing_ok=True)
        attestation.write_text(json.dumps(dict(
            signal=signal, run_id="run-space", author_run_id="run-space", provider="pool-b",
            model="engine-b", head=self.head, posted_by="reviewer", target=ref)))
        forge.write_text(json.dumps(dict(
            repo="forge.example/team/example", target=ref, base=self.base, base_ref="main", head=self.head)))
        args = _Args(repo=str(self.checkout), ref=ref, target=ref, risk="high", forge_state=str(forge),
                     attestation=str(attestation), write_receipt=str(receipt), receipt=None,
                     operation=None, adapter=None, merge_method=None, base=None, head=None, now=None,
                     available=None, full=False, repo_name=None, clear_followup=None, entry=None,
                     catalog=str(self.catalog), assets=self.env["AGENT_ORCHESTRATION_ASSETS"],
                     ledger=str(self.ledger))
        with mock.patch.dict(os.environ, self.env):
            self.assertEqual(orch.land_check_cmd(args), 3)
        self.assertFalse(receipt.exists())

        self.git("checkout", "-q", "-B", "main-space", self.base)
        (self.checkout / "upstream-space.txt").write_text("upstream\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "upstream-space")
        new_base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", new_base)
        self.git("checkout", "-q", "-B", "rebased-space", new_base)
        self.git("cherry-pick", self.head)
        new_head = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", new_base, "--ref", ref,
                 "--author", "pool-a:qwen2_5-coder@high", "--author-role", "implementer")
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        rows[-1]["model"] = historical_id
        self.ledger.write_text("".join(json.dumps(item) + "\n" for item in rows))
        before_ledger = self.ledger.read_text()

        self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", ref,
                 "--base", new_base, "--head", new_head,
                 "--rebase-from", f"{self.base}..{self.head}",
                 "--result", "clean", "--evidence", "checks:green",
                 "--run-id", "rebase-space", "--implementer", "qwen2_5-coder",
                 "--reviewer", "pool-b:engine-b@high", rc=1)
        self.assertEqual(self.ledger.read_text(), before_ledger)

    def test_range_diff_author_uses_single_validated_model(self):
        from tests.test_behaviour import INPUTS

        base_text = (INPUTS / "catalog.yaml").read_text()
        self.catalog = self.root / "cat-engine-dot.yaml"
        self.catalog.write_text(base_text)
        self.add_models({"id": "engine.2", "family": "family-a"},
                        {"id": "engine_2", "family": "family-a"})
        self.ledger.unlink(missing_ok=True)
        self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                 "--author", "pool-a:engine.2@high", "--author-role", "implementer")
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        rows[-1]["model"] = "ENGINE.2"
        self.ledger.write_text("".join(json.dumps(item) + "\n" for item in rows))
        self.review_as("engine.2", "engine-b", run_id="run-dot")

        self.git("checkout", "-q", "-B", "main-dot", self.base)
        (self.checkout / "upstream-dot.txt").write_text("upstream\n")
        self.git("add", "-A")
        self.git("commit", "-qm", "upstream-dot")
        new_base = self.git("rev-parse", "HEAD")
        self.git("update-ref", "refs/remotes/origin/main", new_base)
        self.git("checkout", "-q", "-B", "rebased-dot", new_base)
        self.git("cherry-pick", self.head)
        new_head = self.git("rev-parse", "HEAD")
        self.cli("scope", "--repo", str(self.checkout), "--base", new_base, "--ref", self.ref,
                 "--author", "pool-a:engine.2@high", "--author-role", "implementer")
        rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
        rows[-1]["model"] = "ENGINE.2"
        self.ledger.write_text("".join(json.dumps(item) + "\n" for item in rows))

        out = self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                       "--base", new_base, "--head", new_head,
                       "--rebase-from", f"{self.base}..{self.head}",
                       "--result", "clean", "--evidence", "checks:green",
                       "--run-id", "rebase-dot", "--implementer", "engine.2",
                       "--reviewer", "pool-b:engine-b@high", rc=0)
        self.assertIn("action: review complete", out)
        rebase_rows = [json.loads(line) for line in self.ledger.read_text().splitlines()
                       if json.loads(line).get("event") == "review-round"
                       and json.loads(line).get("run_id") == "rebase-dot"]
        self.assertEqual(len(rebase_rows), 1)
        self.assertEqual(rebase_rows[0].get("scope"), "range-diff")

    def test_attested_receipts_roundtrip_verbatim_and_read_legacy_norm(self):
        self.add_models(
            {"id": "qwen2_5-coder", "name": "Qwen 2.5 Coder", "family": "qwen"},
            {"id": "vendor/qwen:latest", "name": "Qwen Local", "family": "local"},
        )
        signal, ref = self._setup_attested_repo()
        cases = (
            ("verbatim-underscore", "qwen2_5-coder", "qwen2_5-coder", "qwen2_5-coder"),
            ("legacy-underscore", "qwen2_5-coder", "qwen2-5-coder", None),
            ("display-name-routed", "vendor/qwen:latest", "Qwen Local", "vendor/qwen:latest"),
            ("legacy-routed-norm", "vendor/qwen:latest", "vendor-qwen-latest", None),
        )
        for label, catalog_id, logged_mid, expected_stored in cases:
            with self.subTest(case=label):
                self.ledger.unlink(missing_ok=True)
                self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                         "--ref", ref, "--role", "implementer", "--complexity", "standard", "--risk", "high",
                         "--provider", "pool-a", "--model", "engine-a", "--effort", "high",
                         "--requested", "pool-a:engine-a@high", "--effective", "pool-a:engine-a@high")
                if expected_stored is not None:
                    eff = f"pool-b:{logged_mid}@high"
                    self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                             "--ref", ref, "--role", "reviewer", "--complexity", "standard", "--risk", "high",
                             "--provider", "pool-b", "--model", catalog_id, "--effort", "high",
                             "--requested", eff, "--effective", eff)
                    stored = json.loads(self.ledger.read_text().splitlines()[-1])
                    self.assertEqual(stored["effective"], f"pool-b:{expected_stored}@high")
                    self.assertEqual(stored["requested"], f"pool-b:{expected_stored}@high")
                else:
                    legacy_row = {
                        "ts": "2026-11-20T20:00:00+00:00", "event": "select", "repo": "example", "ref": ref,
                        "role": "reviewer", "provider": "pool-b", "model": catalog_id, "effort": "high",
                        "requested": f"pool-b:{logged_mid}@high", "effective": f"pool-b:{logged_mid}@high",
                    }
                    self.ledger.write_text(self.ledger.read_text() + json.dumps(legacy_row) + "\n")
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", ref,
                         "--author", "pool-a:engine-a@high", "--author-role", "implementer")
                self.review_as("engine-a", catalog_id, run_id=f"run-{label}")
                attestation = self.root / f"signal-{label}.json"
                forge = self.root / f"forge-{label}.json"
                receipt = self.root / f"receipt-{label}.json"
                attestation.write_text(json.dumps(dict(
                    signal=signal, run_id=f"run-{label}", author_run_id=f"run-{label}", provider="pool-b",
                    model=catalog_id, head=self.head, posted_by="reviewer", target=ref)))
                forge.write_text(json.dumps(dict(
                    repo="forge.example/team/example", target=ref, base=self.base, base_ref="main", head=self.head)))
                self.assertEqual(self._run_attested_land(ref, attestation, forge, receipt), 0)
                self.assertTrue(receipt.exists())

    def test_display_name_with_separator_attests_and_writes_receipt(self):
        signal, ref = self._setup_attested_repo()
        for label, display_name in (("slash", "Local / Engine"), ("colon", "Local: Engine")):
            with self.subTest(display_name=display_name):
                base_catalog = self.root / "base-catalog.yaml"
                if not base_catalog.exists():
                    from tests.test_behaviour import INPUTS
                    base_catalog.write_text((INPUTS / "catalog.yaml").read_text())
                self.catalog = base_catalog
                self.add_models({"id": "vendor/local:tag", "name": display_name, "family": "local",
                                 "aliases": ["alt/local:tag"]})
                self.ledger.unlink(missing_ok=True)
                self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                         "--ref", ref, "--role", "implementer", "--complexity", "standard", "--risk", "high",
                         "--provider", "pool-a", "--model", "engine-a", "--effort", "high",
                         "--requested", "pool-a:engine-a@high", "--effective", "pool-a:engine-a@high")
                eff = f"pool-b:{display_name}@high"
                self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                         "--ref", ref, "--role", "reviewer", "--complexity", "standard", "--risk", "high",
                         "--provider", "pool-b", "--model", "vendor/local:tag", "--effort", "high",
                         "--requested", eff, "--effective", eff)
                stored = json.loads(self.ledger.read_text().splitlines()[-1])
                self.assertEqual(stored["requested"], "pool-b:vendor/local:tag@high")
                self.assertEqual(stored["effective"], "pool-b:vendor/local:tag@high")
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", ref,
                         "--author", "pool-a:engine-a@high", "--author-role", "implementer")
                self.review_as("engine-a", "vendor/local:tag", run_id=f"run-sep-{label}")
                attestation = self.root / f"signal-sep-{label}.json"
                forge = self.root / f"forge-sep-{label}.json"
                receipt = self.root / f"receipt-sep-{label}.json"
                receipt.unlink(missing_ok=True)
                attestation.write_text(json.dumps(dict(
                    signal=signal, run_id=f"run-sep-{label}", author_run_id=f"run-sep-{label}", provider="pool-b",
                    model="vendor/local:tag", head=self.head, posted_by="reviewer", target=ref)))
                forge.write_text(json.dumps(dict(
                    repo="forge.example/team/example", target=ref, base=self.base, base_ref="main", head=self.head)))
                self.assertEqual(self._run_attested_land(ref, attestation, forge, receipt), 0)
                self.assertTrue(receipt.exists())

                self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                         "--ref", ref, "--role", "reviewer", "--complexity", "standard", "--risk", "high",
                         "--provider", "pool-b", "--model", "vendor/local:tag", "--effort", "high",
                         "--requested", "pool-b:alt/local:tag@high", "--effective", "pool-b:alt/local:tag@high")
                alias_stored = json.loads(self.ledger.read_text().splitlines()[-1])
                self.assertEqual(alias_stored["requested"], "pool-b:alt/local:tag@high")
                self.assertEqual(alias_stored["effective"], "pool-b:alt/local:tag@high")

    def test_legacy_norm_collision_holds_attestation_for_rank_0_and_rank_1(self):
        signal, ref = self._setup_attested_repo()
        cases = (
            ("rank0-dashed", ({"id": "qwen2_5-coder", "family": "qwen"},
                              {"id": "qwen2-5-coder", "family": "other"}),
             "qwen2_5-coder", "qwen2-5-coder", "qwen2-5-coder"),
            ("rank0-original", ({"id": "qwen2_5-coder", "family": "qwen"},
                                {"id": "qwen2-5-coder", "family": "other"}),
             "qwen2_5-coder", "qwen2-5-coder", "qwen2_5-coder"),
            ("rank1-alias", ({"id": "x_y", "family": "family-a"},
                             {"id": "x+y", "family": "family-b"},
                             {"id": "z", "family": "family-c", "aliases": ["x-y"]}),
             "x_y", "x-y", "z"),
        )
        from tests.test_behaviour import INPUTS
        base_text = (INPUTS / "catalog.yaml").read_text()
        for label, extra_models, stored_model, legacy_mid, attested_model in cases:
            with self.subTest(case=label):
                self.catalog = self.root / f"base-{label}.yaml"
                self.catalog.write_text(base_text)
                self.add_models(*extra_models)
                self.ledger.unlink(missing_ok=True)
                self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                         "--ref", ref, "--role", "implementer", "--complexity", "standard", "--risk", "high",
                         "--provider", "pool-a", "--model", "engine-a", "--effort", "high",
                         "--requested", "pool-a:engine-a@high", "--effective", "pool-a:engine-a@high")
                legacy_row = {
                    "ts": "2026-11-20T20:00:00+00:00", "event": "select", "repo": "example", "ref": ref,
                    "role": "reviewer", "provider": "pool-b", "model": stored_model, "effort": "high",
                    "requested": f"pool-b:{legacy_mid}@high", "effective": f"pool-b:{legacy_mid}@high",
                }
                self.ledger.write_text(self.ledger.read_text() + json.dumps(legacy_row) + "\n")
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", ref,
                         "--author", "pool-a:engine-a@high", "--author-role", "implementer")
                self.review_as("engine-a", attested_model, run_id=f"run-{label}")
                attestation = self.root / f"signal-{label}.json"
                forge = self.root / f"forge-{label}.json"
                receipt = self.root / f"receipt-{label}.json"
                receipt.unlink(missing_ok=True)
                attestation.write_text(json.dumps(dict(
                    signal=signal, run_id=f"run-{label}", author_run_id=f"run-{label}", provider="pool-b",
                    model=attested_model, head=self.head, posted_by="reviewer", target=ref)))
                forge.write_text(json.dumps(dict(
                    repo="forge.example/team/example", target=ref, base=self.base, base_ref="main", head=self.head)))
                self.assertEqual(self._run_attested_land(ref, attestation, forge, receipt), 3)
                self.assertFalse(receipt.exists())

    def test_attestation_hold_names_exact_next_command(self):
        signal, ref = self._setup_attested_repo()
        self.scope()
        self.review("unattested", "pool-b", "engine-b")
        out = self.land(rc=3)
        self.assertIn("verify the cross-family review attestation", out)
        self.assertIn("orch.py land-check", out)
        self.assertIn("--attestation", out)

    def test_same_model_rejects_dashed_alias_underscore_and_namespace_duplicates(self):
        models = orch._sibling_module("orch_review_models")
        policy = orch._sibling_module("orch_review_policy")
        base_author = {"id": "engine-6.2-a", "family": "family-a", "provider": "host",
                       "aliases": ["model.6.2", "qwen2_5_alias"]}
        cases = (
            ("dashed-alias", {"id": "model-6-2", "family": "family-b"}),
            ("underscore-alias", {"id": "qwen2-5-alias", "family": "family-b"}),
            ("underscore-id", {"id": "engine_6_2_a", "family": "family-b"}),
            ("family-namespace-id", {"id": "family-a/engine-6-2-a", "family": "family-b"}),
            ("provider-namespace-id", {"id": "host:engine-6-2-a", "family": "family-b"}),
            ("namespace-underscore-id", {"id": "host/engine_6_2_a", "family": "family-b"}),
            ("namespace-alias", {"id": "other-id", "aliases": ["family-a:model-6-2"], "family": "family-b"}),
        )
        for label, duplicate in cases:
            with self.subTest(case=label):
                self.assertTrue(models.same_model(base_author, duplicate))
                self.assertTrue(models.same_model(duplicate, base_author))
                self.assertFalse(policy.independent(base_author, duplicate))
                self.assertFalse(policy.independent(duplicate, base_author))

    def test_explicit_vendor_alias_cannot_be_independent(self):
        original = {"id": "claude-opus-5-5", "family": "anthropic"}
        duplicate = {"id": "anthropic.claude-opus-5-5", "family": "bedrock"}
        models = orch._sibling_module("orch_review_models")
        self.assertFalse(models.same_model(original, duplicate))
        original["aliases"] = [duplicate["id"]]
        self.assertTrue(models.same_model(original, duplicate))
        self.add_models((duplicate["id"], duplicate["family"]))
        self.catalog.write_text(self.catalog.read_text().replace(
            "  - id: engine-a\n", "  - id: engine-a\n    aliases: [anthropic.claude-opus-5-5]\n"))
        self.assertIn("aliases the implementer model", self.review_as("engine-a", duplicate["id"], rc=1))

    def test_alias_refusal_prints_recovery_commands(self):
        self.add_models(("engine.a", "family-b"))
        out = self.review_as("engine-a", "engine.a", rc=1)
        self.assertIn("select --role reviewer --implementer engine-a", out)
        self.assertIn("review-round --repo-dir", out)
        self.assertIn('--reviewer "$REVIEWER"', out)

    def test_implementer_alias_cannot_claim_another_family(self):
        fixture = self.catalog.read_text().replace(
            "  - id: engine-a\n",
            "  - id: engine-6.2-a\n    provider: host\n"
            "    aliases: [engine-a, original.engine, mirror/engine-6-2-a-2026-12-13]\n",
        )
        for candidate in ("engine-6-2-a", "mirror/engine-6-2-a-2026-12-13", "original-engine",
                          "engine_6_2_a", "family-a/engine-6-2-a", "host:engine-6-2-a"):
            with self.subTest(candidate=candidate):
                self.catalog = self.root / "review-models.yaml"
                self.catalog.write_text(fixture + f"""
  - id: {candidate}
    name: Hosted Engine
    family: family-b
    rating: rated
    cost: normal
    scores: {{high: 80}}
""")
                self.ledger.unlink(missing_ok=True)
                self.cli("scope", "--repo", str(self.checkout), "--base", self.base, "--ref", self.ref,
                         "--author", "pool-a:engine-6.2-a@high", "--author-role", "implementer")
                args = ["--repo-dir", str(self.checkout), "--ref", self.ref, *self.range,
                        "--result", "clean", "--evidence", "checks:green", "--implementer", "engine-6.2-a"]
                out = self.cli("review-round", *args, "--run-id", "alias", "--reviewer", f"pool-b:{candidate}@high", rc=1)
                self.assertIn("aliases the implementer model", out)
                self.cli("review-round", *args, "--run-id", "distinct", "--reviewer", "pool-b:engine-b@high")
                self.assertIn("review receipt: cross-family", self.land())

                rows = [json.loads(line) for line in self.ledger.read_text().splitlines()]
                prior_review = next(row for row in rows if row.get("run_id") == "distinct")
                prior_review["model"] = candidate
                self.ledger.write_text("".join(json.dumps(row) + "\n" for row in rows))
                self.assertIn("select --role reviewer", self.land(rc=3))

    def test_review_round_strips_effort_and_pool_prefix_on_implementer_and_select_prints_catalog_id(self):
        self.add_models({"id": "vendor/qwen:latest", "name": "Qwen Local", "family": "qwen"})
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text("providers:\n  - id: pool-a\n  - id: pool-b\n")
        self.scope()
        for idx, impl_spelling in enumerate((
            "engine-a@high",
            "engine-a @ high",
            "pool-a:engine-a@high",
            "pool-a/engine-a @ high",
            "pool-a:engine-a",
            "pool-a/engine-a",
        )):
            with self.subTest(implementer=impl_spelling):
                out = self.review_as(impl_spelling, "engine-b", run_id=f"strip-{idx}")
                self.assertIn("action: review complete", out)

        rejected = self.review_as("engine-a", "Qwen Local", rc=1, run_id="display-name")
        self.assertIn("vendor/qwen:latest", rejected)

        selected = self.cli("select", "--role", "reviewer", "--risk", "high", "--complexity", "standard",
                            "--implementer", "engine-a", "--available", "pool-b:Qwen Local")
        self.assertIn("action: dispatch reviewer pool-b/Qwen Local @ high", selected)
        self.assertIn("catalog_id=vendor/qwen:latest", selected)

        impl_select = self.cli("select", "--role", "implementer", "--risk", "low", "--complexity", "standard",
                               "--available", "pool-b:Qwen Local")
        self.assertIn("action: dispatch pool-b/Qwen Local @ high", impl_select)
        self.assertIn("catalog_id=vendor/qwen:latest", impl_select)
