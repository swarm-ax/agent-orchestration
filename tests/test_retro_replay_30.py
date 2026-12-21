"""Replay 30 consumer repositories through retro harvesting and upstream filing, with zero network."""
import json
import re
from datetime import datetime, timedelta
from pathlib import Path
from unittest.mock import patch

from tests._isolation import bind_orch, isolate_module
from tests._orch_test_support import CLI_NOW, _hours_ago, _OrchCliFixture, orch

setUpModule = isolate_module

ORCH = Path(__file__).resolve().parents[1] / "skills/agent-orchestration/scripts/orch.py"
TARGET = "maintainers/sample-skill"
SIGS = [f"hold:land-check:reason-{n}" for n in range(8)]
REPOS = [f"shop-{n:02d}" for n in range(30)]
RECURRING = "failure:review:timeout"


def marker(signature):
    return f"<!-- orch:friction-signature {signature} -->"


class Forge:
    """In-memory GitHub: consumer tracking issues plus one upstream repository."""

    def __init__(self, test):
        self.test, self.issues, self.comments, self.posts = test, [], {}, 0

    def __call__(self, *args, body=None, raw=False):
        resource = args[-1]
        if re.fullmatch(r"repos/team/shop-\d\d/issues/12", resource):
            return {"labels": [{"name": "retro:upstream"}]}
        if resource == f"repos/{TARGET}":
            return {"full_name": "Maintainers/Sample-Skill"}
        if resource == f"repos/{TARGET}/contents/.github/ISSUE_TEMPLATE/retro-finding.md":
            return "## Observed problem\n"
        if resource == f"repos/{TARGET}/issues?state=open&per_page=100":
            return [self.issues.copy()]
        if resource.startswith(f"repos/{TARGET}/issues/"):
            return {"number": int(resource.rsplit("/", 1)[1])}
        if resource == f"repos/{TARGET}/issues":
            self.posts += 1
            issue = {"number": 100 + self.posts, **body}
            self.issues.append(issue)
            return issue
        if match := re.fullmatch(r"repos/team/(shop-\d\d)/issues/12/comments(\?per_page=100)?", resource):
            if match[2]:
                return [self.comments.get(match[1], []).copy()]
            self.comments.setdefault(match[1], []).append(body)
            return body
        self.test.fail(f"unexpected GitHub call: {args!r}")


class Replay30(_OrchCliFixture):
    def setUp(self):
        super().setUp()
        self.invoke = bind_orch(ORCH, self.root, "--assets", str(self.assets), "--ledger", str(self.ledger), "--now", CLI_NOW)
        self.forge = Forge(self)
        self.enterContext(patch.object(orch._sibling_module("orch_retro_upstream"), "_upstream_github", side_effect=self.forge))

    def enable(self, extra=""):
        self.write_assets(f"  retro: {{upstream_auto: [{TARGET}]{extra}}}\n")

    def claim(self, repo):
        self.seed({"event": "retro", "phase": "start", "repo": repo, "ts": _hours_ago(1), "claim": repo},
                  {"event": "filing", "repo": repo, "ts": _hours_ago(1), "claim": repo, "ref": "group", "issue": "#12"})

    def file(self, repo, signature, *, title=None, want=0, extra=()):
        """Route one finding from `repo`; the title is unique per repo so only the signature can match."""
        self.claim(repo)
        draft = self.root / f"{repo}.md"
        draft.write_text(f"# retro: {title or 'Fix routing ' + repo[-2:]}\n\n## Observed problem\n\nRouting is wrong in {repo[-2:]}.\n\n"
                         f"{marker(signature)}\n", encoding="utf-8")
        rc, out = self.invoke("retro-check", "--repo", repo, "--claim", repo, "--upstream", f"https://github.com/team/{repo}/issues/12",
                              "--target-repo", TARGET, "--issue-body", draft, *extra)
        self.assertEqual(rc, want, out)
        return out

    def created(self):
        return [row["created"] for row in self.rows() if row["event"] == "retro-upstream" and "created" in row]

    def cache(self, number, stamp, **entry):
        (self.assets.parent / ".forge-states.json").write_text(json.dumps({TARGET: {str(number): {
            "state": "closed", "closed_at": stamp, "ts": stamp, "signatures": [SIGS[0]], **entry}}}), encoding="utf-8")

    def test_harvest_reaches_advisories_board_and_backlog_across_30_repos(self):
        rows = []
        for n, repo in enumerate(REPOS):
            old = n < 20
            version = "0.138.0" if old else "0.139.0"
            rows.append({"event": "select", "repo": repo, "ref": f"s-{n}", "ts": f"2026-11-20T10:{n:02d}:00Z", "skill_version": version})
            if old or n < 25:
                hit = {"event": "friction", "signature": RECURRING, "repo": repo, "ref": f"PR-{n}", "run_id": f"run-{n}",
                       "ts": f"2026-11-20T11:{n:02d}:00Z", "skill_version": version, "severity": "P3", "category": "unknown",
                       "component": "skill:agent-orchestration", "source": "log"}
                keyed = {**hit, "idempotency_key": f"k{n}"} if n % 3 == 0 else hit
                rows.extend([keyed, dict(keyed)] if n % 3 != 2 else [hit])
        self.seed(*rows)
        out = self.cli("retro-check", "--repo", REPOS[0])
        self.assertIn(f"advisory: signature {RECURRING}: 25 deduplicated hit(s) across 25 repo(s); improved 0.138.0 -> 0.139.0", out)
        board = self.cli("board", flags=("--assets", str(self.assets), "--ledger", str(self.ledger), "--now", CLI_NOW))
        self.assertIn(f"recurring: {RECURRING} | 25 occurrence(s)", board)
        self.assertIn(f"action: file an issue for {RECURRING} with {marker(RECURRING)}", board)
        (self.assets.parent / ".forge-states.json").write_text(json.dumps({"team/shop-00": {"5": {
            "state": "open", "ts": _hours_ago(2), "signatures": [RECURRING]}}}), encoding="utf-8")
        self.assertIn("#5: unverified, 25 occurrence(s)", self.cli("backlog", "--repo", REPOS[0]))

    def test_real_receipts_from_30_repos_feed_clusters_and_the_board(self):
        args = orch.argparse.Namespace(assets=str(self.assets), ledger=str(self.ledger), now=CLI_NOW)
        for n, repo in enumerate(REPOS):
            orch._Gate(args, "land-check", f"PR-{n}", repo=repo).hold("review-ledger")
            orch._Gate(args, "land-check", f"PR-{n}", repo=repo).hold("stale-base")
            if n < 10:
                self.cli("log", "--outcome", "failed", "--role", "implementer", "--repo", repo, "--ref", f"PR-{n}",
                         "--failure-class", "infra", "--failure-stage", "dispatch")
        out = self.cli("retro-check", "--repo", REPOS[0])
        self.assertIn("advisory: signature hold:land-check:review-ledger: 30 deduplicated hit(s) across 30 repo(s)", out)
        self.assertIn("advisory: signature failure:dispatch:infra: 10 deduplicated hit(s) across 10 repo(s)", out)
        self.assertNotIn("stale-base", out)
        board = self.cli("board", flags=("--assets", str(self.assets), "--ledger", str(self.ledger), "--now", CLI_NOW))
        self.assertIn("recurring: hold:land-check:review-ledger | 30 occurrence(s)", board)
        self.assertNotIn("stale-base", board)

    def test_30_repos_produce_one_upstream_issue_per_signature(self):
        self.enable()
        for n, repo in enumerate(REPOS):
            self.file(repo, SIGS[n % 4])
        self.assertEqual((len(self.forge.issues), self.forge.posts), (4, 4))
        self.assertEqual(self.created().count(True), 4)
        self.assertEqual(self.created().count(False), 26)
        for n, signature in enumerate(SIGS[:4]):
            self.assertEqual(sum(marker(signature) in issue["body"] for issue in self.forge.issues), 1, n)

    def test_cap_holds_the_sixth_signature_but_allows_adoption(self):
        self.enable()
        self.forge.issues.append({"number": 9, "title": "Pre-existing finding", "body": f"x\n{marker(SIGS[7])}"})
        for n in range(5):
            self.file(REPOS[n], SIGS[n])
        self.assertEqual(self.created(), [True] * 5)
        out = self.file(REPOS[5], SIGS[5], want=1)
        self.assertIn(f"{TARGET} reached 5/day new upstream issues on 2026-11-20 UTC", out)
        self.assertEqual(self.forge.posts, 5)
        self.file(REPOS[6], SIGS[2], title="Fix routing again")
        self.file(REPOS[7], SIGS[7], title="Completely different title")
        self.assertEqual((self.forge.posts, self.created()), (5, [True] * 5 + [False, False]))
        self.assertIn("issues/9", self.rows()[-1]["issue"] + "/")
        self.write_assets(f"  retro: {{upstream_auto: [{TARGET}], upstream_new_cap_per_day: 6}}\n")
        self.file(REPOS[5], SIGS[5])
        self.assertEqual(self.forge.posts, 6)

    def test_closed_duplicates_hold_inside_the_window_and_never_overflow(self):
        self.enable()
        stamp = (datetime.fromisoformat(CLI_NOW) - timedelta(days=10)).isoformat()
        self.cache(7, stamp)
        out = self.file(REPOS[0], SIGS[0], want=1)
        self.assertIn(f"https://github.com/{TARGET}/issues/7 closed within 30 days", out)
        for days in (2**31 - 1, 10_000_000):
            self.enable(f", closed_dedup_days: {days}")
            self.assertIn("closed within", self.file(REPOS[1], SIGS[0], want=1))
        self.cache(7, stamp, signature_unverified=True)
        self.file(REPOS[2], SIGS[0])
        self.assertEqual(self.forge.posts, 1)
        self.forge.issues.clear()
        self.enable(", closed_dedup_days: 5")
        self.cache(7, stamp)
        self.file(REPOS[3], SIGS[0], title="Fix routing outside the window")
        self.forge.issues.clear()
        self.cache(7, (datetime.fromisoformat(CLI_NOW) + timedelta(days=1)).isoformat())
        self.enable(f", closed_dedup_days: {2**31 - 1}")
        self.file(REPOS[4], SIGS[0], title="Fix routing future")
        self.assertEqual(self.created().count(True), 3)

    def test_without_upstream_auto_local_retro_is_unchanged(self):
        self.seed(*({"event": "friction", "repo": repo, "ref": f"PR-{n}", "ts": _hours_ago(3), "severity": "P3",
                     "category": "unknown", "note": f"plain {n}"} for n, repo in enumerate(REPOS)))
        before = self.cli("retro-check", "--repo", REPOS[0])
        self.claim(REPOS[1])
        draft = self.root / "draft.md"
        draft.write_text(f"# retro: Fix routing\n\n## Observed problem\n\nRouting.\n\n{marker(SIGS[0])}\n", encoding="utf-8")
        rc, out = self.invoke("retro-check", "--repo", REPOS[1], "--claim", REPOS[1], "--upstream",
                              f"https://github.com/team/{REPOS[1]}/issues/12", "--target-repo", TARGET, "--issue-body", draft)
        self.assertEqual(rc, 0, out)
        self.assertIn("obtain owner approval", out)
        self.assertEqual((self.forge.issues, self.created()), ([], []))
        self.assertEqual([row for row in self.rows() if row["event"] == "retro-upstream"], [])
        self.assertEqual(self.cli("retro-check", "--repo", REPOS[0]), before)
        self.write_assets("  retro: {upstream_auto: [other/skill]}\n")
        self.assertIn("obtain owner approval", self.file(REPOS[2], SIGS[0]))
        self.assertEqual(self.forge.posts, 0)

    def test_private_terms_are_rejected_before_any_post(self):
        self.enable()
        terms = self.root / "private-terms.txt"
        terms.write_text("secret-codename\n", encoding="utf-8")
        with patch.dict("os.environ", AO_PRIVATE_TERMS=str(terms)):
            out = self.file(REPOS[0], SIGS[0], title="Fix routing for Secret-Codename", want=1)
            self.assertIn("remove the private term from the upstream issue title", out)
            self.assertNotIn("secret-codename", out.casefold())
            self.assertEqual(self.forge.posts, 0)
            self.file(REPOS[1], SIGS[0])
        self.assertEqual(self.forge.posts, 1)
