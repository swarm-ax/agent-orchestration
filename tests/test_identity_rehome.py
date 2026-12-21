"""Cross-project re-homing of misattributed external='unverified' bare PR-N rows (#1299)."""

import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from tests._isolation import isolate_module, run_cli, run_orch
from tests._orch_test_support import ORCH, orch
from tests.test_behaviour import INPUTS, SKILL, behaviour

setUpModule = isolate_module
refs = orch._refs
correction = orch._sibling_module("orch_identity_corrections")
scope_io = orch._sibling_module("orch_identity_scope_io")
scope_mod = orch._sibling_module("orch_gate_identity_scope")

REPO_A_REMOTE = "github.com/owner/repo-a"
REPO_B_REMOTE = "github.com/owner/repo-b"
REPO_C_REMOTE = "github.com/owner/repo-c"
REPO_A_REF = f"{REPO_A_REMOTE}#1297"
REPO_B_REF = f"{REPO_B_REMOTE}#1297"
REPO_C_REF = f"{REPO_C_REMOTE}#1297"
GITLAB_B_REMOTE = "gitlab.example/owner/repo-b"
GITLAB_B_MR = f"https://{GITLAB_B_REMOTE}/-/merge_requests/1297"


def _init_repo(path, repo_name, remote_url, env):
    policy = path / ".agents/orchestration.md"
    policy.parent.mkdir(parents=True, exist_ok=True)
    policy.write_text(f"- Repo-name: {repo_name}\n- High risk: index.txt\n", encoding="utf-8")
    base, head = behaviour.fixture_checkout(path, env)
    behaviour.fixture_target(path, env, base)
    subprocess.run(["git", "-C", str(path), "remote", "set-url", "origin", remote_url], check=True)
    return base, head


class CrossProjectRehome(unittest.TestCase):
    def setUp(self):
        self.root = Path(self.enterContext(tempfile.TemporaryDirectory())).resolve()
        self.env = behaviour.fixture_env(self.root)
        self.ledger = self.root / "ledger.jsonl"
        self.catalog = INPUTS / "catalog.yaml"
        self.assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        self.assets.write_text(
            "preferences:\n  review:\n    max_rounds: 1\n",
            encoding="utf-8",
        )
        self.repo_a = self.root / "repo-a"
        self.repo_b = self.root / "repo-b"
        self.base_a, self.head_a = _init_repo(self.repo_a, "repo-a", f"https://{REPO_A_REMOTE}.git", self.env)
        self.base_b, self.head_b = _init_repo(self.repo_b, "repo-b", f"https://{REPO_B_REMOTE}.git", self.env)

    def _misattributed_row(self, *, repo="repo-a", ref="PR-1297", run_id="old-b", base=None, head=None, result="findings"):
        return {
            "event": "review-round",
            "role": "reviewer",
            "repo": repo,
            "ref": ref,
            "run_id": run_id,
            "base": base or self.base_b,
            "head": head or self.head_b,
            "provider": "pool-b",
            "model": "engine-b",
            "effort": "high",
            "implementer": "engine-a",
            "family": "family-b",
            "author_family": "family-a",
            "relation": "cross-family",
            "evidence": ["checks:green"],
            "result": result,
            "charge_v1": 1,
            "ref_identity": {
                "version": 1,
                "kind": "local",
                "namespace": repo,
                "local_id": ref,
                "external": "unverified",
            },
        }

    def _orch(self, *args, rc=0):
        status, output = run_orch(orch, ORCH, [*args, "--catalog", str(self.catalog)], self.root, self.env)
        self.assertEqual(status, rc, output)
        return output

    def _correct(self, repo_dir, *args, rc=0):
        return self._orch(
            "correct-identity", "--repo-dir", str(repo_dir), "--ledger", str(self.ledger),
            "--assets", str(self.assets), *args, rc=rc,
        )

    def _write_rows(self, rows):
        self.ledger.write_text("".join(json.dumps(r) + "\n" for r in rows), encoding="utf-8")

    def _decision_rows(self):
        return [row for _, row in orch._ledger.backend(str(self.ledger)).iter_decisions() if row.get("event") != "gate"]

    def test_rehome_unblocks_repo_a_and_preserves_history_for_repo_b(self):
        row = self._misattributed_row()
        cap_row = {
            "event": "review-cap",
            "repo": "repo-a",
            "ref": "PR-1297",
            "decision": "redesign",
            "reason": "repo-b cap decision",
            "base": self.base_b,
            "head": self.head_b,
            "ref_identity": dict(row["ref_identity"]),
        }
        d = correction.digest(row)
        d_cap = correction.digest(cap_row)
        self._write_rows([row, cap_row])

        sel_held = self._orch(
            "select", "--role", "reviewer", "--repo", "repo-a", "--repo-dir", str(self.repo_a),
            "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_A_REF,
            "--available", "pool-a:engine-a,pool-b:engine-b", "--implementer", "engine-a",
            "--complexity", "standard", "--risk", "low",
            rc=3,
        )
        self.assertIn("correct-identity", sel_held)

        esc_held = self._orch(
            "escalate", "--repo", str(self.repo_a), "--role", "implementer", "--cause", "rework",
            "--current", "pool-a:engine-a@medium", "--complexity", "standard", "--risk", "low",
            "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_A_REF,
            "--available", "pool-a:engine-a,pool-b:engine-b",
            rc=3,
        )
        self.assertIn("correct-identity", esc_held)

        cap_held = self._orch(
            "review-round", "--cap", "--repo-dir", str(self.repo_a),
            "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_A_REF,
            rc=3,
        )
        self.assertIn("correct-identity", cap_held)

        wrong_out = self._correct(self.repo_a, "--digest", d, "--ref", REPO_B_REF, "--dry-run", rc=1)
        self.assertIn("choose a matching fetch-proven item", wrong_out)
        self.assertIn("--repo-dir <its checkout>", wrong_out)

        before = self.ledger.read_bytes()
        preview = self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, "--dry-run", rc=0)
        self.assertIn(f"rehome: {d}", preview)
        self.assertIn("repo=repo-a", preview)
        self.assertIn("repo=repo-b", preview)
        self.assertIn(REPO_B_REF, preview)
        self.assertIn("rehome valid", preview)
        self.assertEqual(self.ledger.read_bytes(), before)

        recorded = self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, rc=0)
        self.assertIn("rehome recorded", recorded)
        self.assertTrue(self.ledger.read_bytes().startswith(before))
        recorded_cap = self._correct(self.repo_b, "--digest", d_cap, "--ref", REPO_B_REF, rc=0)
        self.assertIn("rehome recorded", recorded_cap)
        rows_after = self._decision_rows()
        self.assertEqual(len(rows_after), 4)
        corr_row = rows_after[2]
        self.assertEqual(corr_row["event"], correction.EVENT)
        self.assertEqual(corr_row["repo"], "repo-b")
        self.assertEqual(corr_row["rehome_from"], "repo-a")
        self.assertEqual(corr_row["row_digest"], d)

        replay = self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, rc=0)
        self.assertIn("rehome already recorded", replay)
        self.assertEqual(len(self._decision_rows()), 4)

        repo_c = self.root / "repo-c"
        _init_repo(repo_c, "repo-c", f"https://{REPO_C_REMOTE}.git", self.env)
        conflict = self._correct(repo_c, "--digest", d, "--ref", REPO_C_REF, "--dry-run", rc=1)
        self.assertIn("conflicting correction", conflict)

        full = correction.bindings(orch, list(orch._ledger.backend(str(self.ledger)).iter_decisions()))
        for _ in range(2):
            loaded = correction.load_bindings(orch, str(self.ledger))
            self.assertEqual(loaded[d], ("pr", REPO_B_REMOTE, "1297"))
            self.assertEqual(loaded[d_cap], ("pr", REPO_B_REMOTE, "1297"))
            self.assertEqual(loaded.rehomes[d][:2], ("repo-a", "repo-b"))
            self.assertEqual(dict(loaded), dict(full))
            self.assertEqual(loaded.rehomes, full.rehomes)

        bundle_a = scope_io.project_ledger_scope(
            orch, raw_ref=REPO_A_REF, repo_name="repo-a", repo_dir=str(self.repo_a),
            ledger_path=str(self.ledger), fetch_remotes=(REPO_A_REMOTE,), load_corrections=True,
        )
        self.assertEqual(bundle_a.snapshot.unresolved_items, ())
        self.assertEqual(bundle_a.snapshot.same_items, ())

        sel_ok = self._orch(
            "select", "--role", "reviewer", "--repo", "repo-a", "--repo-dir", str(self.repo_a),
            "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_A_REF,
            "--available", "pool-a:engine-a,pool-b:engine-b", "--implementer", "engine-a",
            "--complexity", "standard", "--risk", "low",
            rc=0,
        )
        self.assertNotIn("correct-identity", sel_ok)

        esc_ok = self._orch(
            "escalate", "--repo", str(self.repo_a), "--role", "implementer", "--cause", "rework",
            "--current", "pool-a:engine-a@medium", "--complexity", "standard", "--risk", "low",
            "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_A_REF,
            "--available", "pool-a:engine-a,pool-b:engine-b",
            rc=0,
        )
        self.assertNotIn("correct-identity", esc_ok)

        cap_ok = self._orch(
            "review-round", "--cap", "--repo-dir", str(self.repo_a),
            "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_A_REF,
            rc=3,
        )
        self.assertIn("review cap has not been reached (0/1)", cap_ok)
        self.assertNotIn("correct-identity", cap_ok)

        bundle_b = scope_io.project_ledger_scope(
            orch, raw_ref=REPO_B_REF, repo_name="repo-b", repo_dir=str(self.repo_b),
            ledger_path=str(self.ledger), fetch_remotes=(REPO_B_REMOTE,), load_corrections=True,
        )
        self.assertEqual(len(bundle_b.snapshot.same_items), 2)
        rehomed_item = next(it for it in bundle_b.snapshot.same_items if it.entry.digest == d)
        self.assertEqual(rehomed_item.entry.project, "repo-b")
        self.assertEqual(rehomed_item.entry.position, 0)
        self.assertEqual(rehomed_item.entry.metadata.get("rehomed_from"), "repo-a")
        cap_b = self._orch(
            "review-round", "--cap", "--repo-dir", str(self.repo_b),
            "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_B_REF,
            rc=0,
        )
        self.assertNotIn("correct-identity", cap_b)
        self.assertNotIn("has not been reached", cap_b)

        res = run_cli(
            SKILL / "scripts/orch.py", "ledger-check", "--ledger", str(self.ledger),
            cwd=self.root, env=self.env, capture_output=True, text=True,
        )
        self.assertEqual((res.returncode, res.stdout), (0, "ok: no ledger gaps found\n"))

    def test_rehome_rejects_already_proven_legacy_and_unverified_kind_rows(self):
        cases = (
            ("proven_pr", {
                "event": "review-round", "role": "reviewer", "repo": "repo-a", "ref": REPO_A_REF,
                "run_id": "p1", "result": "findings",
                "ref_identity": refs.resolve_ref(orch, REPO_A_REF, "repo-a", [REPO_A_REMOTE]),
            }),
            ("proven_unknown", {
                "event": "review-round", "role": "reviewer", "repo": "repo-a", "ref": f"{REPO_A_REMOTE}#1297",
                "run_id": "p2", "result": "findings",
                "ref_identity": {
                    "version": 1, "authority": "github.com", "repo_path": "owner/repo-a",
                    "kind": "unknown", "item_id": "1297", "proof": {"fetch": REPO_A_REMOTE},
                },
            }),
            ("adapter_proven", {
                "event": "review-round", "role": "reviewer", "repo": "repo-a", "ref": REPO_A_REF,
                "run_id": "p3", "result": "findings",
                "ref_identity": {
                    "version": 1, "authority": "github.com", "repo_path": "owner/repo-a",
                    "kind": "pr", "item_id": "1297",
                    "proof": {"adapter": "github", "target": REPO_A_REF},
                },
            }),
            ("legacy_no_fact", {
                "event": "review-round", "role": "reviewer", "repo": "repo-a", "ref": "PR-1297",
                "run_id": "p4", "result": "findings",
            }),
            ("kind_unverified", {
                "event": "review-round", "role": "reviewer", "repo": "repo-a", "ref": "#1297",
                "run_id": "p5", "result": "findings",
                "ref_identity": {"version": 1, "kind": "unverified", "item_id": "1297"},
            }),
            ("local_only", {
                "event": "review-round", "role": "reviewer", "repo": "repo-a", "ref": "PR-1297",
                "run_id": "p6", "result": "findings",
                "ref_identity": {"version": 1, "kind": "local", "namespace": "repo-a", "local_id": "PR-1297"},
            }),
        )
        for name, row in cases:
            with self.subTest(case=name):
                d = correction.digest(row)
                self._write_rows([row])
                before = self.ledger.read_bytes()
                self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, "--dry-run", rc=1)
                self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, rc=1)
                self.assertEqual(self.ledger.read_bytes(), before)

                forged = {
                    "event": correction.EVENT, "repo": "repo-b", "rehome_from": "repo-a",
                    "row_digest": d, "identity": refs.resolve_ref(orch, REPO_B_REF, "repo-b", [REPO_B_REMOTE]),
                    "ts": "2026-12-20T00:00:00+00:00",
                }
                self._write_rows([row, forged])
                bound = correction.bindings(orch, list(enumerate([row, forged])))
                self.assertIsNone(bound.get(d))
                self.assertNotIn(d, bound.rehomes)
                bundle_b = scope_io.project_ledger_scope(
                    orch, raw_ref=REPO_B_REF, repo_name="repo-b", repo_dir=str(self.repo_b),
                    ledger_path=str(self.ledger), fetch_remotes=(REPO_B_REMOTE,), load_corrections=True,
                )
                self.assertEqual(bundle_b.snapshot.same_items, ())

    def test_rehome_rejects_missing_proof_and_mismatched_target(self):
        row = self._misattributed_row()
        d = correction.digest(row)
        self._write_rows([row])
        before = self.ledger.read_bytes()

        for bad_ref in (
            "PR-1297",
            f"{REPO_B_REMOTE}#9999",
            f"{REPO_C_REMOTE}#1297",
            f"https://{REPO_B_REMOTE}/issues/1297",
        ):
            with self.subTest(bad_ref=bad_ref):
                self._correct(self.repo_b, "--digest", d, "--ref", bad_ref, "--dry-run", rc=1)
                self._correct(self.repo_b, "--digest", d, "--ref", bad_ref, rc=1)
                self.assertEqual(self.ledger.read_bytes(), before)

        repo_b_fact = refs.resolve_ref(orch, REPO_B_REF, "repo-b", [REPO_B_REMOTE])
        unproven_fact = refs.resolve_ref(orch, REPO_B_REF, "repo-b", [])
        for name, corr_row in (
            ("missing_rehome_from", {
                "event": correction.EVENT, "repo": "repo-b", "row_digest": d, "identity": repo_b_fact,
            }),
            ("wrong_rehome_from", {
                "event": correction.EVENT, "repo": "repo-b", "rehome_from": "repo-c",
                "row_digest": d, "identity": repo_b_fact,
            }),
            ("unproven_identity", {
                "event": correction.EVENT, "repo": "repo-b", "rehome_from": "repo-a",
                "row_digest": d, "identity": unproven_fact,
            }),
            ("empty_event_repo", {
                "event": correction.EVENT, "repo": "", "rehome_from": "repo-a",
                "row_digest": d, "identity": repo_b_fact,
            }),
        ):
            with self.subTest(forged=name):
                self._write_rows([row, corr_row])
                bound = correction.load_bindings(orch, str(self.ledger))
                self.assertIsNone(bound.get(d))
                self.assertNotIn(d, bound.rehomes)

    def test_rehome_preserves_split_numbering_route(self):
        gitlab_b = self.root / "gitlab-b"
        _init_repo(gitlab_b, "repo-b", f"https://{GITLAB_B_REMOTE}.git", self.env)
        row = self._misattributed_row()
        d = correction.digest(row)
        self._write_rows([row])

        preview = self._correct(gitlab_b, "--digest", d, "--ref", GITLAB_B_MR, "--dry-run", rc=0)
        self.assertIn("rehome valid", preview)
        self.assertIn(GITLAB_B_MR, preview)
        self._correct(gitlab_b, "--digest", d, "--ref", GITLAB_B_MR, rc=0)

        bundle_mr = scope_io.project_ledger_scope(
            orch, raw_ref=GITLAB_B_MR, repo_name="repo-b", repo_dir=str(gitlab_b),
            ledger_path=str(self.ledger), fetch_remotes=(GITLAB_B_REMOTE,), load_corrections=True,
        )
        self.assertEqual(len(bundle_mr.snapshot.same_items), 1)
        bundle_issue = scope_io.project_ledger_scope(
            orch, raw_ref=f"https://{GITLAB_B_REMOTE}/-/issues/1297", repo_name="repo-b",
            repo_dir=str(gitlab_b), ledger_path=str(self.ledger), fetch_remotes=(GITLAB_B_REMOTE,),
            load_corrections=True,
        )
        self.assertEqual(bundle_issue.snapshot.same_items, ())

    def test_rehome_does_not_bypass_row_listing_isolation(self):
        row = self._misattributed_row()
        d = correction.digest(row)
        self._write_rows([row])
        listing = self._correct(self.repo_b, "--dry-run", rc=0)
        self.assertNotIn(d, listing)
        self.assertNotIn("old-b", listing)

    def test_rehome_adapter_only_fact_rejected(self):
        row = self._misattributed_row()
        d = correction.digest(row)
        self._write_rows([row])
        adapter_fact = {
            "version": 1, "authority": "github.com", "repo_path": "owner/repo-b",
            "kind": "pr", "item_id": "1297",
            "proof": {"adapter": "github", "target": REPO_B_REF},
        }
        forged = {
            "event": correction.EVENT, "repo": "repo-b", "rehome_from": "repo-a",
            "row_digest": d, "identity": adapter_fact,
        }
        bound = correction.bindings(orch, list(enumerate([row, forged])))
        self.assertIsNone(bound.get(d))
        self.assertNotIn(d, bound.rehomes)

    def test_rehome_lock_drift_revalidates_before_writing(self):
        store_mod = orch._sibling_module("orch_store")
        row = self._misattributed_row()
        d = correction.digest(row)
        self._write_rows([row])
        orig_iter = store_mod.JsonlStore.iter_decisions
        calls = [0]

        def drifted(store, *args, **kwargs):
            items = list(orig_iter(store, *args, **kwargs))
            calls[0] += 1
            if calls[0] == 2:
                with open(store.path, "a", encoding="utf-8") as stream:
                    stream.write(json.dumps(row) + "\n")
            return iter(items)

        with patch.object(store_mod.JsonlStore, "iter_decisions", drifted):
            out = self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, rc=1)
        self.assertIn("select one uncertain row", out)
        self.assertEqual(len(self._decision_rows()), 2)

    def test_rehome_preserves_pull_requests_and_pull_routes_and_cap(self):
        cases = (
            ("bitbucket", "bitbucket.org/owner/repo-b", "https://bitbucket.org/owner/repo-b/pull-requests/1297"),
            ("ghe", "github.example/owner/repo-b", "https://github.example/owner/repo-b/pull/1297"),
        )
        for name, remote, url in cases:
            with self.subTest(forge=name):
                checkout = self.root / f"{name}-b"
                _init_repo(checkout, "repo-b", f"https://{remote}.git", self.env)
                row = self._misattributed_row()
                cap_row = {
                    "event": "review-cap",
                    "repo": "repo-a",
                    "ref": "PR-1297",
                    "decision": "redesign",
                    "reason": f"{name} cap",
                    "base": self.base_b,
                    "head": self.head_b,
                    "ref_identity": dict(row["ref_identity"]),
                }
                d, d_cap = correction.digest(row), correction.digest(cap_row)
                self._write_rows([row, cap_row])

                preview = self._correct(checkout, "--digest", d, "--ref", url, "--dry-run", rc=0)
                self.assertIn("rehome valid", preview)
                self.assertIn(url, preview)
                self.assertNotIn("/-/merge_requests/", preview)

                self._correct(checkout, "--digest", d, "--ref", url, rc=0)
                self._correct(checkout, "--digest", d_cap, "--ref", url, rc=0)

                bundle = scope_io.project_ledger_scope(
                    orch, raw_ref=url, repo_name="repo-b", repo_dir=str(checkout),
                    ledger_path=str(self.ledger), fetch_remotes=(remote,), load_corrections=True,
                )
                self.assertEqual(bundle.snapshot.unresolved_items, ())
                self.assertEqual(len(bundle.snapshot.same_items), 2)
                self.assertEqual({it.entry.raw_ref for it in bundle.snapshot.same_items}, {url})

                cap_out = self._orch(
                    "review-round", "--cap", "--repo-dir", str(checkout),
                    "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", url,
                    rc=0,
                )
                self.assertNotIn("correct-identity", cap_out)
                self.assertNotIn("has not been reached", cap_out)

    def test_rehome_incomplete_event_missing_repo_cannot_be_masked(self):
        row = self._misattributed_row()
        d = correction.digest(row)
        repo_b_fact = refs.resolve_ref(orch, REPO_B_REF, "repo-b", [REPO_B_REMOTE])
        incomplete = {
            "event": correction.EVENT,
            "rehome_from": "repo-a",
            "row_digest": d,
            "identity": repo_b_fact,
            "ts": "2026-12-20T00:00:00+00:00",
        }
        complete = dict(incomplete, repo="repo-b", ts="2026-12-20T00:01:00+00:00")
        for order, corr_rows in (
            ("incomplete_before_complete", [incomplete, complete]),
            ("complete_before_incomplete", [complete, incomplete]),
        ):
            with self.subTest(order=order):
                stream = [row, *corr_rows]
                self._write_rows(stream)
                direct = correction.bindings(orch, list(enumerate(stream)))
                self.assertIsNone(direct.get(d))
                self.assertNotIn(d, direct.rehomes)
                loaded = correction.load_bindings(orch, str(self.ledger))
                self.assertIsNone(loaded.get(d))
                self.assertNotIn(d, loaded.rehomes)
                bundle_b = scope_io.project_ledger_scope(
                    orch, raw_ref=REPO_B_REF, repo_name="repo-b", repo_dir=str(self.repo_b),
                    ledger_path=str(self.ledger), fetch_remotes=(REPO_B_REMOTE,), load_corrections=True,
                )
                self.assertEqual(bundle_b.snapshot.same_items, ())
                err = self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, rc=1)
                self.assertIn("conflicting correction", err)

    def test_rehome_rejects_non_pr_n_external_unverified_and_issue_destinations(self):
        repo_b_issue = f"https://{REPO_B_REMOTE}/issues/1297"
        cases = (
            ("hash_to_issue", "#1297", repo_b_issue),
            ("bare_num_to_issue", "1297", repo_b_issue),
            ("pr_space_to_pr", "PR 1297", REPO_B_REF),
            ("pr_dash_to_issue", "PR-1297", repo_b_issue),
        )
        for name, ref_label, target_ref in cases:
            with self.subTest(case=name):
                row = self._misattributed_row(ref=ref_label, run_id=f"bad-{name}")
                d = correction.digest(row)
                self._write_rows([row])
                before = self.ledger.read_bytes()
                self._correct(self.repo_b, "--digest", d, "--ref", target_ref, "--dry-run", rc=1)
                self._correct(self.repo_b, "--digest", d, "--ref", target_ref, rc=1)
                self.assertEqual(self.ledger.read_bytes(), before)

                forged = {
                    "event": correction.EVENT,
                    "repo": "repo-b",
                    "rehome_from": "repo-a",
                    "row_digest": d,
                    "identity": refs.resolve_ref(orch, target_ref, "repo-b", [REPO_B_REMOTE]),
                    "ts": "2026-12-20T00:00:00+00:00",
                }
                self._write_rows([row, forged])
                bound = correction.bindings(orch, list(enumerate([row, forged])))
                self.assertIsNone(bound.get(d))
                self.assertNotIn(d, bound.rehomes)
                loaded = correction.load_bindings(orch, str(self.ledger))
                self.assertIsNone(loaded.get(d))
                self.assertNotIn(d, loaded.rehomes)
                bundle_b = scope_io.project_ledger_scope(
                    orch, raw_ref=target_ref, repo_name="repo-b", repo_dir=str(self.repo_b),
                    ledger_path=str(self.ledger), fetch_remotes=(REPO_B_REMOTE,), load_corrections=True,
                )
                self.assertEqual(bundle_b.snapshot.same_items, ())

    def test_rehome_rejects_whitespace_only_event_repo(self):
        row = self._misattributed_row()
        d = correction.digest(row)
        repo_b_fact = refs.resolve_ref(orch, REPO_B_REF, "repo-b", [REPO_B_REMOTE])
        alias_map = {".": "repo-b"}
        raw_assets = {"preferences": {"ledger": {"repo_aliases": alias_map}}}
        alias_assets = self.root / "dot-alias.yaml"
        alias_assets.write_text(
            "preferences:\n  review:\n    max_rounds: 1\n  ledger:\n    repo_aliases:\n      '.': repo-b\n",
            encoding="utf-8",
        )
        complete = {
            "event": correction.EVENT,
            "repo": "repo-b",
            "rehome_from": "repo-a",
            "row_digest": d,
            "identity": repo_b_fact,
            "ts": "2026-12-20T00:01:00+00:00",
        }
        for bad_repo in ("  ", " \t"):
            ws_event = dict(complete, repo=bad_repo, ts="2026-12-20T00:00:00+00:00")
            for name, corr_rows, use_alias in (
                ("standalone_plain", [ws_event], False),
                ("standalone_alias", [ws_event], True),
                ("ws_before_complete", [ws_event, complete], True),
                ("complete_before_ws", [complete, ws_event], True),
            ):
                with self.subTest(bad_repo=repr(bad_repo), case=name):
                    aliases = alias_map if use_alias else {}
                    stream = [row, *corr_rows]
                    self._write_rows(stream)
                    direct = correction.bindings(orch, list(enumerate(stream)), aliases=aliases)
                    self.assertIsNone(direct.get(d))
                    self.assertNotIn(d, direct.rehomes)
                    loaded = correction.load_bindings(orch, str(self.ledger), aliases=aliases)
                    self.assertIsNone(loaded.get(d))
                    self.assertNotIn(d, loaded.rehomes)
                    bundle_b = scope_io.project_ledger_scope(
                        orch, raw_ref=REPO_B_REF, repo_name="repo-b", repo_dir=str(self.repo_b),
                        ledger_path=str(self.ledger), fetch_remotes=(REPO_B_REMOTE,),
                        raw_assets=raw_assets if use_alias else None, load_corrections=True,
                    )
                    self.assertEqual(bundle_b.snapshot.same_items, ())
                    assets_path = alias_assets if use_alias else self.assets
                    err = self._orch(
                        "correct-identity", "--repo-dir", str(self.repo_b), "--ledger", str(self.ledger),
                        "--assets", str(assets_path), "--digest", d, "--ref", REPO_B_REF, rc=1,
                    )
                    self.assertIn("conflicting correction", err)

    def test_rehome_rejects_whitespace_in_stored_ref(self):
        rehome_mod = orch._sibling_module("orch_identity_rehome")
        repo_b_fact = refs.resolve_ref(orch, REPO_B_REF, "repo-b", [REPO_B_REMOTE])
        key = ("pr", REPO_B_REMOTE, "1297")
        for bad_ref in ("PR-1297\n", " PR-1297 "):
            with self.subTest(ref=repr(bad_ref)):
                row = self._misattributed_row(ref="PR-1297", run_id=f"ws-{len(bad_ref)}")
                row["ref"] = bad_ref
                d = correction.digest(row)
                self.assertFalse(rehome_mod.is_external_unverified(orch, row))
                self.assertFalse(rehome_mod.can_rehome(orch, correction, row, key, "repo-b", "repo-a", {}, fact=repo_b_fact))
                self._write_rows([row])
                before = self.ledger.read_bytes()
                self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, "--dry-run", rc=1)
                self._correct(self.repo_b, "--digest", d, "--ref", REPO_B_REF, rc=1)
                self.assertEqual(self.ledger.read_bytes(), before)
                forged = {
                    "event": correction.EVENT,
                    "repo": "repo-b",
                    "rehome_from": "repo-a",
                    "row_digest": d,
                    "identity": repo_b_fact,
                    "ts": "2026-12-20T00:00:00+00:00",
                }
                self._write_rows([row, forged])
                bound = correction.bindings(orch, list(enumerate([row, forged])))
                self.assertIsNone(bound.get(d))
                self.assertNotIn(d, bound.rehomes)
                loaded = correction.load_bindings(orch, str(self.ledger))
                self.assertIsNone(loaded.get(d))
                self.assertNotIn(d, loaded.rehomes)
                bundle_b = scope_io.project_ledger_scope(
                    orch, raw_ref=REPO_B_REF, repo_name="repo-b", repo_dir=str(self.repo_b),
                    ledger_path=str(self.ledger), fetch_remotes=(REPO_B_REMOTE,), load_corrections=True,
                )
                self.assertEqual(bundle_b.snapshot.same_items, ())

    def test_rehome_rejects_blank_and_padded_namespace_keeps_explicit_dot(self):
        rehome_mod = orch._sibling_module("orch_identity_rehome")
        repo_a_fact = refs.resolve_ref(orch, REPO_A_REF, "repo-a", [REPO_A_REMOTE])
        key_a = ("pr", REPO_A_REMOTE, "1297")
        alias_map = {".": "repo-b"}
        raw_assets = {"preferences": {"ledger": {"repo_aliases": alias_map}}}
        alias_assets = self.root / "dot-alias-ns.yaml"
        alias_assets.write_text(
            "preferences:\n  review:\n    max_rounds: 1\n  ledger:\n    repo_aliases:\n      '.': repo-b\n",
            encoding="utf-8",
        )
        for bad_ns in ("  ", "\t", "\n", "\u00a0", " .", "repo-b "):
            with self.subTest(namespace=repr(bad_ns)):
                row = self._misattributed_row(repo="repo-b", run_id=f"ns-{len(bad_ns)}-{ord(bad_ns[0])}")
                row["ref_identity"]["namespace"] = bad_ns
                d = correction.digest(row)
                self.assertFalse(rehome_mod.is_external_unverified(orch, row))
                self.assertFalse(rehome_mod.can_rehome(
                    orch, correction, row, key_a, "repo-a", "repo-b", alias_map, fact=repo_a_fact,
                ))
                self._write_rows([row])
                before = self.ledger.read_bytes()
                for extra in (("--dry-run",), ()):
                    self._orch(
                        "correct-identity", "--repo-dir", str(self.repo_a), "--ledger", str(self.ledger),
                        "--assets", str(alias_assets), "--digest", d, "--ref", REPO_A_REF, *extra, rc=1,
                    )
                    self.assertEqual(self.ledger.read_bytes(), before)

        ctrl = self._misattributed_row(repo="repo-b", run_id="ns-dot-ok")
        ctrl["ref_identity"]["namespace"] = "."
        ctrl_cap = {
            "event": "review-cap", "repo": "repo-b", "ref": "PR-1297",
            "decision": "redesign", "reason": "dot alias cap",
            "base": self.base_b, "head": self.head_b, "ref_identity": dict(ctrl["ref_identity"]),
        }
        d_ctrl, d_ctrl_cap = correction.digest(ctrl), correction.digest(ctrl_cap)
        self._write_rows([ctrl, ctrl_cap])
        self.assertTrue(rehome_mod.is_external_unverified(orch, ctrl))
        self.assertTrue(rehome_mod.can_rehome(
            orch, correction, ctrl, key_a, "repo-a", "repo-b", alias_map, fact=repo_a_fact,
        ))
        before = self.ledger.read_bytes()
        preview = self._orch(
            "correct-identity", "--repo-dir", str(self.repo_a), "--ledger", str(self.ledger),
            "--assets", str(alias_assets), "--digest", d_ctrl, "--ref", REPO_A_REF, "--dry-run", rc=0,
        )
        self.assertIn("rehome valid", preview)
        self.assertEqual(self.ledger.read_bytes(), before)
        for target_d in (d_ctrl, d_ctrl_cap):
            recorded = self._orch(
                "correct-identity", "--repo-dir", str(self.repo_a), "--ledger", str(self.ledger),
                "--assets", str(alias_assets), "--digest", target_d, "--ref", REPO_A_REF, rc=0,
            )
            self.assertIn("rehome recorded", recorded)
        bundle_a = scope_io.project_ledger_scope(
            orch, raw_ref=REPO_A_REF, repo_name="repo-a", repo_dir=str(self.repo_a),
            ledger_path=str(self.ledger), fetch_remotes=(REPO_A_REMOTE,),
            raw_assets=raw_assets, load_corrections=True,
        )
        self.assertEqual(len(bundle_a.snapshot.same_items), 2)
        cap_out = self._orch(
            "review-round", "--cap", "--repo-dir", str(self.repo_a),
            "--ledger", str(self.ledger), "--assets", str(alias_assets), "--ref", REPO_A_REF, rc=0,
        )
        self.assertNotIn("correct-identity", cap_out)
        self.assertNotIn("has not been reached", cap_out)

    def test_rehome_rejects_padded_project_names(self):
        rehome_mod = orch._sibling_module("orch_identity_rehome")
        row = self._misattributed_row()
        d = correction.digest(row)
        repo_b_fact = refs.resolve_ref(orch, REPO_B_REF, "repo-b", [REPO_B_REMOTE])
        key_b = ("pr", REPO_B_REMOTE, "1297")
        base_event = {
            "event": correction.EVENT, "repo": "repo-b", "rehome_from": "repo-a",
            "row_digest": d, "identity": repo_b_fact, "ts": "2026-12-20T00:00:00+00:00",
        }
        for padded in (" repo-b ", "\trepo-b", "repo-b\n", "\u00a0repo-b\u00a0"):
            with self.subTest(bad_to=repr(padded)):
                self.assertFalse(rehome_mod.can_rehome(
                    orch, correction, row, key_b, padded, "repo-a", {}, fact=repo_b_fact,
                ))
                ev = dict(base_event, repo=padded)
                stream = [row, ev]
                self._write_rows(stream)
                direct = correction.bindings(orch, list(enumerate(stream)))
                self.assertIsNone(direct.get(d))
                self.assertNotIn(d, direct.rehomes)
                loaded = correction.load_bindings(orch, str(self.ledger))
                self.assertIsNone(loaded.get(d))
                self.assertNotIn(d, loaded.rehomes)
                bundle_b = scope_io.project_ledger_scope(
                    orch, raw_ref=REPO_B_REF, repo_name="repo-b", repo_dir=str(self.repo_b),
                    ledger_path=str(self.ledger), fetch_remotes=(REPO_B_REMOTE,), load_corrections=True,
                )
                self.assertEqual(bundle_b.snapshot.same_items, ())
                bundle_a = scope_io.project_ledger_scope(
                    orch, raw_ref=REPO_A_REF, repo_name="repo-a", repo_dir=str(self.repo_a),
                    ledger_path=str(self.ledger), fetch_remotes=(REPO_A_REMOTE,), load_corrections=True,
                )
                self.assertEqual(len(bundle_a.snapshot.unresolved_items), 1)
                cap_a = self._orch(
                    "review-round", "--cap", "--repo-dir", str(self.repo_a),
                    "--ledger", str(self.ledger), "--assets", str(self.assets), "--ref", REPO_A_REF, rc=3,
                )
                self.assertIn("correct-identity", cap_a)
                self.assertNotIn("has not been reached", cap_a)

        for padded_from in (" repo-a ", "\trepo-a", "repo-a\n", "\u00a0repo-a\u00a0"):
            with self.subTest(bad_from=repr(padded_from)):
                self.assertFalse(rehome_mod.can_rehome(
                    orch, correction, row, key_b, "repo-b", padded_from, {}, fact=repo_b_fact,
                ))
                ev = dict(base_event, rehome_from=padded_from)
                stream = [row, ev]
                self._write_rows(stream)
                self.assertIsNone(correction.bindings(orch, list(enumerate(stream))).get(d))
                self.assertIsNone(correction.load_bindings(orch, str(self.ledger)).get(d))

                bad_row = self._misattributed_row(repo=padded_from, run_id=f"pad-{len(padded_from)}")
                bad_row["ref_identity"]["namespace"] = "repo-a"
                d_bad = correction.digest(bad_row)
                self.assertFalse(rehome_mod.can_rehome(
                    orch, correction, bad_row, key_b, "repo-b", padded_from, {}, fact=repo_b_fact,
                ))
                self._write_rows([bad_row])
                before = self.ledger.read_bytes()
                self._correct(self.repo_b, "--digest", d_bad, "--ref", REPO_B_REF, "--dry-run", rc=1)
                self._correct(self.repo_b, "--digest", d_bad, "--ref", REPO_B_REF, rc=1)
                self.assertEqual(self.ledger.read_bytes(), before)
                ev_bad = dict(base_event, row_digest=d_bad, rehome_from=padded_from)
                self._write_rows([bad_row, ev_bad])
                self.assertIsNone(correction.load_bindings(orch, str(self.ledger)).get(d_bad))
