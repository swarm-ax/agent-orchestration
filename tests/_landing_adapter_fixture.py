"""Shared checkout and receipt fixtures for landing and review tests."""

from functools import lru_cache
from io import BytesIO
import json
import os
from pathlib import Path
import sys
import tempfile
import unittest
from zipfile import ZipFile

from tests._orch_test_support import run_module_smoke
from tests._target_fixture import TargetFixture
from tests.test_behaviour import INPUTS, SKILL, behaviour


@lru_cache(maxsize=8)
def _receipt_template(fixture_type, _path_env, _orch_bin):
    """Snapshot one seed per fixture type, Git PATH and orchestration engine.

    Each restored ledger rebuilds its locks and stat-based caches locally.
    """
    with tempfile.TemporaryDirectory(prefix="ao-receipt-template-") as folder:
        fixture = fixture_type()
        fixture._init_workspace(Path(folder))
        extra = fixture._build_template()
        archive = BytesIO()
        with ZipFile(archive, "w") as template:
            for path in sorted(fixture.root.rglob("*")):
                if path.suffix != ".lock" and not path.name.endswith("-cache.json"):
                    template.write(path, path.relative_to(fixture.root))
        return archive.getvalue(), fixture.base, fixture.head, extra


class ReceiptFixture(TargetFixture, unittest.TestCase):
    cli_runner = run_module_smoke
    ref = "EX-7"

    def setUp(self):
        self._restore_template(ReceiptFixture)

    def _restore_template(self, fixture_type):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        self._init_workspace(Path(folder.name))
        archive, self.base, self.head, extra = _receipt_template(
            fixture_type, self.env["PATH"], os.environ.get("ORCH_BIN") or "",
        )
        with ZipFile(BytesIO(archive)) as template:
            template.extractall(self.root)
        self.range = ["--base", self.base, "--head", self.head]
        return extra

    def _init_workspace(self, root):
        self.root = root
        self.env = behaviour.fixture_env(self.root)
        self.checkout = self.root / "checkout"
        self.policy = self.checkout / ".agents/orchestration.md"
        self.ledger = self.root / "ledger.jsonl"
        self.catalog = INPUTS / "catalog.yaml"

    def _build_template(self):
        self.checkout.mkdir()
        self.policy.parent.mkdir()
        self.policy.write_text(
            '- Repo-name: example\n- High risk: index.txt\n'
            '- Review-options: {"cross_family_high_risk": true}\n'
            '- Surface: {"delegate_high_risk": true}\n'
        )
        self.base, self.head = behaviour.fixture_checkout(self.checkout, self.env)
        behaviour.fixture_target(self.checkout, self.env, self.base)
        self.range = ["--base", self.base, "--head", self.head]

    def review_limit(self, maximum):
        Path(self.env["AGENT_ORCHESTRATION_ASSETS"]).write_text(
            f"preferences: {{review: {{max_rounds: {maximum}}}}}\n", encoding="utf-8")

    def cli(self, command, *args, rc=0):
        result = self.cli_runner(
            SKILL / "scripts/orch.py", command, *args, "--catalog", str(self.catalog),
            cwd=self.root, env=self.env, capture_output=True, text=True,
        )
        self.assertEqual(result.returncode, rc, result.stdout + result.stderr)
        return result.stdout

    def scope(self):
        return self.cli("scope", "--repo", str(self.checkout), "--base", self.base,
                        "--ref", self.ref, "--author", "pool-a:engine-a@high", "--author-role", "orchestrator")

    def review(self, run, provider, model):
        return self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                        "--run-id", run, "--result", "clean", "--evidence", "checks:green",
                        "--implementer", "engine-a", "--reviewer", f"{provider}:{model}@high", *self.range)

    def land(self, *options, risk="high", rc=0):
        return self.cli("land-check", "--repo", str(self.checkout), "--ref", self.ref,
                        "--risk", risk, *self.range, *options, rc=rc)

    def record(self, run, head, *options, base=None, result="clean", reviewer="pool-b:engine-b@high", rc=0):
        return self.cli("review-round", "--repo-dir", str(self.checkout), "--ref", self.ref,
                        "--run-id", run, "--result", result, "--evidence", "checks:green",
                        "--base", base or self.base, "--head", head, *options,
                        *(("--implementer", "engine-a", "--reviewer", reviewer) if reviewer else ()), rc=rc)

    def advance(self, description):
        (self.checkout / "index.txt").write_text(description + "\n", encoding="utf-8")
        self.git("commit", "-qam", description)
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.scope()
        return self.head


class LandingAdapterFixture(ReceiptFixture):
    ref = "forge.example/team/example#7"

    def setUp(self):
        self._restore_template(LandingAdapterFixture)
        self.target = json.loads(self.forge.read_text())
        self.adapter.chmod(0o700)

    def _init_workspace(self, root):
        super()._init_workspace(root)
        self.forge = self.root / "forge.json"
        self.calls = self.root / "calls.jsonl"
        self.receipt = self.root / "receipt.json"
        self.live_attestation = self.root / "live-attestation.json"
        self.adapter = self.root / "adapter"

    def _build_template(self):
        super()._build_template()
        old_head = self.head
        policy = self.policy.read_text().split("- Surface:", 1)[0]
        self.git("checkout", "--quiet", "--detach", self.base)
        self.policy.write_text(policy)
        self.git("add", ".agents/orchestration.md")
        self.git("commit", "--quiet", "-m", "base policy")
        self.base = self.git("rev-parse", "HEAD")
        self.git("cherry-pick", old_head)
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.git("remote", "set-url", "origin", "git@forge.example:team/example.git")
        self.target = dict(repo="forge.example/team/example", target=self.ref, base=self.base, base_ref="main", head=self.head)
        self.adapter.write_text(f"#!{sys.executable}\n" + """
import json
from pathlib import Path
import sys

state = Path("forge.json")
target = json.loads(state.read_text())
request = json.load(sys.stdin)
with Path("calls.jsonl").open("a") as calls:
    calls.write(json.dumps(request) + "\\n")
assert request.pop("target") == target["target"]
operation = request.pop("operation")
supplied = request.pop("attestation", None)
live_file = Path("live-attestation.json")
live = json.loads(live_file.read_text()) if live_file.exists() else None
verified = (live is not None and supplied == live and live["head"] == target["head"]
            and live["target"] == target["target"])
if operation == "read":
    next_head = target.pop("next_head", None)
    next_base = target.pop("next_base", None)
    print(json.dumps(dict(target, attestation=live) if verified else target))
    if next_base:
        state.write_text(json.dumps(dict(target, base=next_base)))
    if next_head:
        state.write_text(json.dumps(dict(target, head=next_head)))
elif operation == "status" and Path("status-enabled").exists():
    print(json.dumps({"status": "not admitted"}))
else:
    drift = Path("drift.json")
    if drift.exists():
        target.update(json.loads(drift.read_text()))
    assert supplied is None or verified
    assert request == dict(repo=target["repo"], expected_base=target["base"],
                           expected_base_ref=target["base_ref"], expected_head=target["head"])
    Path("applied").write_text(operation)
""")
        self.set_forge()
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main")
        self.scope()
        self.review("cross", "pool-b", "engine-b")

    def set_forge(self, **fields):
        state = {**self.target, **fields}
        if state["base"] in (self.base, self.target["base"]) or "base_ref" in fields:
            self.git("update-ref", "refs/remotes/origin/" + state["base_ref"], state["base"])
        self.forge.write_text(json.dumps(state))

    def set_base_policy(self, text, path=".agents/orchestration.md", *, mode="100644", tree=None, fallback=False):
        """Build a commit on the base side without changing the candidate or its index."""
        content = self.root / "base-policy.txt"
        content.write_text(text)
        base_env = self.env
        self.env = {**base_env, "GIT_INDEX_FILE": str(self.root / "base-index")}
        try:
            self.git("read-tree", tree or self.base)
            if fallback:
                self.git("update-index", "--force-remove", ".agents/orchestration.md")
            blob = self.git("hash-object", "-w", str(content))
            self.git("update-index", "--add", "--cacheinfo", f"{mode},{blob},{path}")
            tree = self.git("write-tree")
            tip = self.git("commit-tree", tree, "-p", self.base, "-m", "base policy")
        finally:
            self.env = base_env
        self.git("update-ref", "refs/remotes/origin/main", tip)
        self.target["base"] = tip
        state = json.loads(self.forge.read_text())
        self.forge.write_text(json.dumps(dict(state, base=tip)))
        return tip

    def base_policy(self):
        return self.git("show", self.target["base"] + ":.agents/orchestration.md") + "\n"

    def operations(self):
        return [json.loads(line)["operation"] for line in self.calls.read_text().splitlines()]

    def gate(self, *options, rc=0):
        return self.cli("land-check", "--repo", str(self.checkout), "--ref", self.ref, "--risk", "high",
                        "--adapter", str(self.adapter), "--target", self.ref, *options, rc=rc)

    def prepare(self, *options, rc=0):
        return self.gate("--write-receipt", str(self.receipt), *options, rc=rc)

    def execute(self, operation, *options, rc=0):
        return self.gate("--receipt", str(self.receipt), "--operation", operation, *options, rc=rc)

    def rebase(self):
        old_head = self.head
        self.git("checkout", "--quiet", "--detach", self.base)
        (self.checkout / "unrelated").write_text("new base\n")
        self.git("add", "unrelated")
        self.git("commit", "--quiet", "-m", "advance base")
        self.base = self.git("rev-parse", "HEAD")
        self.git("cherry-pick", old_head)
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        self.target["base"] = self.base
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.set_forge(head=self.head)
        self.scope()

    def adopt_policy_tip(self, *, review=True):
        old_head = self.head
        self.base = self.target["base"]
        self.git("checkout", "--quiet", "--detach", self.base)
        self.git("cherry-pick", old_head)
        self.head = self.git("rev-parse", "HEAD")
        self.range = ["--base", self.base, "--head", self.head]
        state = json.loads(self.forge.read_text())
        self.forge.write_text(json.dumps(dict(state, head=self.head)))
        self.git("update-ref", "refs/remotes/origin/main", self.base)
        self.scope()
        if review:
            self.review("policy-update", "pool-b", "engine-b")

    def write_legacy_policy(self, association=None, *, followup_ref=None, approval=None):
        assets = Path(self.env["AGENT_ORCHESTRATION_ASSETS"])
        preferences = {}
        if association is not None:
            preferences["legacy_item_refs"] = association
        if approval is not None:
            preferences["authorized_exceptions"] = [approval]
        content = "preferences:\n  review: " + json.dumps(preferences) + "\n"
        if followup_ref is not None:
            content += "followups: " + json.dumps([
                {"kind": "preferred-review", "ref": followup_ref, "needs": "!family-a/T4"},
            ]) + "\n"
        assets.write_text(content)
        return assets

    def review_attestation(self, signal="status:independent"):
        self.set_base_policy(self.base_policy() + f"- Review-signal: {signal}\n")
        self.adopt_policy_tip()
        for role, pool, model in (("implementer", "pool-a", "engine-a"), ("reviewer", "pool-b", "engine-b")):
            effective = f"{pool}:{model}@high"
            self.cli("log", "--event", "select", "--repo-dir", str(self.checkout), "--repo", "example",
                     "--ref", self.ref, "--role", role,
                     "--complexity", "standard", "--risk", "high", "--provider", pool, "--model", model,
                     "--effort", "high", "--requested", effective, "--effective", effective)
        attestation = self.root / "signal.json"
        evidence = dict(signal=signal, run_id="cross", author_run_id="cross", provider="pool-b",
                        model="engine-b", head=self.head, posted_by="reviewer", target=self.ref)
        return attestation, evidence
