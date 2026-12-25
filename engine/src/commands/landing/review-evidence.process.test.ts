// Differential process tests against real Python (`orch_landing_check.py` and
// `orch_review_verification.py`) for B7a P6: `_landing_rows`, `_budget_ready`,
// `_hold_review_findings`, `_landing_review_evidence`, `pending_verification` (#1769 + short
// `--base` counterexample), `#1716 v2` `linkedFindings`, and silent `Defer`.
// Uses only temp HOME and TMPDIR (never touches real `~/.config`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { reviewEntries } from "../review/ledger-read.ts";
import type { Recorded } from "../review/linked-findings.ts";
import type { ReviewOptions } from "../review/outcome.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import {
  budgetReady,
  holdReviewFindings,
  landingReviewEvidence,
  landingRows,
} from "./review-evidence.ts";
import {
  applicableApprovals,
  checkLandingVerification,
  pendingVerification,
  validWaiver,
} from "./review-verification.ts";
import { LandingError } from "./stop.ts";

const ROOT = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const OPTIONS: ReviewOptions = {
  max_rounds: 3,
  stop_on_regression: false,
  after_cap_blocking: ["security"],
  block_followups_before_cap: false,
  round_counting: "patch",
};

const B0 = "0".repeat(40);
const B1 = "1".repeat(40);
const B2 = "2".repeat(40);
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const H3 = "c".repeat(40);
const REPO = "example";
const REF = "github.com/org/example#42";
const ISSUE = "github.com/org/example#7";

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
rv = orch._sibling_module("orch_review_verification")

class Gate:
    def __init__(self):
        self.inputs = {}
        self.last_reason = None
        self.calls = []
        self.assets = {}
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason
        self.calls.append([reason, action, record])
        return 3

def run_pending(op):
    rows = op["rows"]
    accepted = [(n, r) for n, r in op["accepted"]]
    landing = tuple(op["landing"])
    rebase_errors = {int(k): v for k, v in op["rebase_errors"].items()}
    qualifies = lambda row, prefix: row.get("relation") != "same-family" and op["qualify"]
    author_for = lambda b, h: ({"model": "impl-a", "role": "implementer"} if op["has_author"] else None)
    orig_covers = rv._covers_gap
    rv._covers_gap = lambda c, rd, ex, gap: False
    try:
        pending, missing = rv.pending_verification(
            core, op["repo_dir"], landing, rows, accepted, qualifies, author_for, op["options"], rebase_errors,
        )
        return ["ok", [r.get("run_id") for r in pending], list(missing) if missing else None]
    except ValueError as exc:
        return ["error", str(exc)]
    finally:
        rv._covers_gap = orig_covers

def run_landing_rows(op):
    policy = types.SimpleNamespace(
        ledger_path=op["ledger"], repo=op["repo"], ref=op["ref"],
        aliases=op["aliases"], trusted_names=set(op["trusted_names"]),
        options=op["options"], required=op["validate"],
    )
    try:
        rows = lc._landing_rows(core, policy, op["strict"], set(op["names"]), legacy=op["legacy"], hold_only=op["hold_only"])
        return ["ok", [r.get("run_id") for r in rows]]
    except ValueError as exc:
        return ["error", str(exc)]

def run_budget_ready(op):
    rows = [dict(r) for r in op["rows"]]
    accepted = [(n, dict(r)) for n, r in op["accepted"]]
    try:
        ready = lc._budget_ready(core, rows, accepted, op["limit_run"], op["recovery"])
        return ["ok", [[r.get("run_id"), r.get("head"), r.get("dirty")] for r in ready]]
    except ValueError as exc:
        return ["error", str(exc)]

def run_hold_findings(op):
    gate = Gate()
    a = argparse.Namespace(plan=op["plan"])
    inherited = [dict(r) for r in op["inherited"]]
    blocked = [inherited[i] if isinstance(i, int) else dict(i) for i in op["blocked"]]
    out = io.StringIO()
    orig_full = core._FULL
    core._FULL = op["full"]
    inputs_mod = core._sibling_module("orch_review_inputs")
    cont_mod = core._sibling_module("orch_review_containment")
    orig_rebased = inputs_mod.rebased_resolution_action
    orig_rec = cont_mod.recovery_commands
    inputs_mod.rebased_resolution_action = lambda *args, **kwargs: "rebased-action"
    cont_mod.recovery_commands = lambda *args, **kwargs: op["commands"]
    try:
        with contextlib.redirect_stdout(out):
            rc = lc._hold_review_findings(
                core, a, "/tmp/repo", op["repo"], op["ref"], gate, blocked, inherited,
                op["cap_recovery"], tuple(op["current"]), [], op["options"],
            )
        return ["ok", rc, gate.calls, out.getvalue().splitlines()]
    finally:
        core._FULL = orig_full
        inputs_mod.rebased_resolution_action = orig_rebased
        cont_mod.recovery_commands = orig_rec

def run_valid_waiver(op):
    return ["ok", bool(rv.valid_waiver(core, op["row"]))]

def run_check_landing(op):
    gate = Gate()
    a = argparse.Namespace(
        base=op["base"], assets="/tmp/assets.yaml", catalog=None, ledger=None,
        current_harness=None, ref=op["ref"],
    )
    item = types.SimpleNamespace(ref=op["ref"])
    preflight = types.SimpleNamespace(gate=gate, repo_dir="/tmp/repo", item=item, clearing=op["clearing"])
    policy = types.SimpleNamespace(
        ref=op["ref"], repo=op["repo"], aliases={}, legacy_item=None,
        approval_assets={"preferences": {"review": {"authorized_exceptions": op["approvals"]}}},
        options=op["options"],
    )
    out = io.StringIO()
    orig_covers = rv._covers_gap
    orig_qual = core._review_deltas._contained_fix_qualifier
    rv._covers_gap = lambda c, rd, ex, gap: False
    core._review_deltas._contained_fix_qualifier = lambda *args, **kwargs: (
        lambda row, prefix: row.get("relation") != "same-family" and op["qualify"]
    )
    try:
        with contextlib.redirect_stdout(out):
            rc = rv.check_landing(
                core, a, preflight, policy, op["rows"], [(n, r) for n, r in op["accepted"]],
                lambda: {}, lambda b, h: ({"model": "impl-a", "role": "implementer"} if op["has_author"] else None),
                set(), op["head"], lc._review_exception_matches, {},
            )
        return ["ok", rc, gate.calls, out.getvalue().splitlines(), gate.inputs.get("waived_verification") is not None]
    finally:
        rv._covers_gap = orig_covers
        core._review_deltas._contained_fix_qualifier = orig_qual

OPS = {
    "pending": run_pending,
    "landing_rows": run_landing_rows,
    "budget_ready": run_budget_ready,
    "hold_findings": run_hold_findings,
    "valid_waiver": run_valid_waiver,
    "check_landing": run_check_landing,
}
print(json.dumps([OPS[op["kind"]](op) for op in json.load(sys.stdin)]))
`;

function sandboxEnv(homeDir: string): NodeJS.ProcessEnv {
  return {
    PATH: process.env.PATH ?? "",
    HOME: homeDir,
    TMPDIR: process.env.TMPDIR ?? "/dev/shm",
    AO_NO_DAEMON: "1",
    AO_REQUIRE_ENGINE_SANDBOX: "1",
    PYTHONIOENCODING: "utf-8",
  };
}

function runOracle(homeDir: string, ops: readonly Record<string, unknown>[]): unknown[] {
  const proc = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    encoding: "utf8",
    env: sandboxEnv(homeDir),
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as unknown[];
}

const round = (runId: string, result: string, base: string, head: string, extra: Row = {}): Row => ({
  event: "review-round",
  run_id: runId,
  repo: REPO,
  ref: REF,
  base,
  head,
  dirty: false,
  result,
  evidence: ["ok"],
  role: "reviewer",
  relation: "cross-family",
  ...extra,
});

void test("differential parity against real Python: pending_verification (#1769 + short --base), check_landing, _landing_rows, _budget_ready, _hold_review_findings", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ao-p6-diff-"));
  const homeDir = join(dir, "home");
  const ledger = join(dir, "ledger.jsonl");
  try {
    const ledgerData: Row[] = [
      round("r1", "clean", B0, H1, { repo: "inferred-only" }),
      round("r2", "findings", B0, H1, { repo: "inferred-only", finding_classes: { security: 1 } }),
      round("r3", "clean", B0, H1, { repo: "inferred-only", unexecuted: ["tests"] }),
      round("r4", "clean", B0, H1, { repo: REPO }),
      round("r5", "clean", B0, H1, { repo: REPO, scope: "range-diff", old_base: "not-a-sha", old_head: H1 }),
    ];
    writeFileSync(ledger, ledgerData.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const gap1 = round("g1", "findings", B0, H1, { finding_classes: { "follow-up": 1 }, unexecuted: ["regression matrix"] });
    const gap2 = round("g2", "findings", B1, H2, { finding_classes: { "follow-up": 1 }, unexecuted: ["native bridge"] });
    const cleanFull = round("c1", "clean", B2, H3);
    const sameFam = round("s1", "clean", B2, H3, { relation: "same-family" });
    const delta = round("d1", "clean", B2, H3, { delta_from: H2 });
    const ownGap = round("o1", "clean", B2, H3, { unexecuted: ["own"] });
    const waiver = {
      repo: REPO,
      ref: REF,
      base: B2,
      head: H3,
      approval: "https://example.invalid/waiver/1",
      verification: ["regression matrix"],
    };

    const ops: Record<string, unknown>[] = [
      // 0: #1769 full --base clears across rebases
      { kind: "pending", repo_dir: dir, landing: [B2, H3], rows: [gap1, gap2, cleanFull], accepted: [], rebase_errors: {}, qualify: true, has_author: true, options: OPTIONS },
      // 1: #1769 counterexample: short 7-char --base NEVER matches
      { kind: "pending", repo_dir: dir, landing: [B2.slice(0, 7), H3], rows: [gap1, gap2, cleanFull], accepted: [], rebase_errors: {}, qualify: true, has_author: true, options: OPTIONS },
      // 2: #1769 counterexample: short 12-char --base NEVER matches
      { kind: "pending", repo_dir: dir, landing: [B2.slice(0, 12), H3], rows: [gap1, cleanFull], accepted: [], rebase_errors: {}, qualify: true, has_author: true, options: OPTIONS },
      // 3: delta does not clear
      { kind: "pending", repo_dir: dir, landing: [B2, H3], rows: [gap1, delta], accepted: [], rebase_errors: {}, qualify: true, has_author: true, options: OPTIONS },
      // 4: same-family does not clear
      { kind: "pending", repo_dir: dir, landing: [B2, H3], rows: [gap1, sameFam], accepted: [], rebase_errors: {}, qualify: true, has_author: true, options: OPTIONS },
      // 5: own UNEXECUTED does not clear
      { kind: "pending", repo_dir: dir, landing: [B2, H3], rows: [gap1, ownGap], accepted: [], rebase_errors: {}, qualify: true, has_author: true, options: OPTIONS },
      // 6: missing scope when author_for returns None
      { kind: "pending", repo_dir: dir, landing: [B2, H3], rows: [gap1, cleanFull], accepted: [], rebase_errors: {}, qualify: false, has_author: false, options: OPTIONS },
      // 7: _landing_rows hold_only=True
      { kind: "landing_rows", ledger, repo: REPO, ref: REF, aliases: {}, names: [REPO, "inferred-only"], trusted_names: [REPO], options: OPTIONS, strict: true, validate: true, legacy: false, hold_only: true },
      // 8: _landing_rows hold_only=False
      { kind: "landing_rows", ledger, repo: REPO, ref: REF, aliases: {}, names: [REPO], trusted_names: [REPO], options: OPTIONS, strict: true, validate: true, legacy: false, hold_only: false },
      // 9: _budget_ready candidate binding + limit_run match
      { kind: "budget_ready", rows: [round("b1", "clean", B0, H1, { dirty: true })], accepted: [[1, round("b1", "clean", B0, H2, { candidate_sha256: "abc", dirty: false })]], limit_run: "b1", recovery: "rec" },
      // 10: _budget_ready limit_run miss raises ValueError
      { kind: "budget_ready", rows: [round("b1", "clean", B0, H1)], accepted: [[1, round("b1", "clean", B0, H1)]], limit_run: "other", recovery: "rec-msg" },
      // 11: _hold_review_findings with cap_recovery and inherited + blocked
      { kind: "hold_findings", repo: REPO, ref: REF, inherited: [gap1], blocked: [0, round("b2", "findings", B0, H1)], cap_recovery: "cap-rec", current: [B2, H3], options: OPTIONS, full: false, plan: false, commands: [] },
      // 12: _hold_review_findings rebased resolution
      { kind: "hold_findings", repo: REPO, ref: REF, inherited: [], blocked: [round("b2", "findings", B0, H1)], cap_recovery: null, current: [B2, H3], options: OPTIONS, full: false, plan: false, commands: [] },
      // 13: valid_waiver true & false
      { kind: "valid_waiver", row: waiver },
      { kind: "valid_waiver", row: { ...waiver, base: B2.slice(0, 7) } },
      // 14: check_landing with short --base vs waiver vs uppercase full --base
      { kind: "check_landing", repo: REPO, ref: REF, base: B2.slice(0, 7), head: H3, rows: [gap1, cleanFull], accepted: [], options: { ...OPTIONS, allow_authorized_exception: true }, approvals: [], clearing: false, qualify: true, has_author: true },
      { kind: "check_landing", repo: REPO, ref: REF, base: B2.toUpperCase(), head: H3, rows: [gap1, cleanFull], accepted: [], options: { ...OPTIONS, allow_authorized_exception: true }, approvals: [], clearing: false, qualify: true, has_author: true },
      { kind: "check_landing", repo: REPO, ref: REF, base: B2, head: H3, rows: [gap1], accepted: [], options: { ...OPTIONS, allow_authorized_exception: true }, approvals: [waiver], clearing: false, qualify: true, has_author: true },
    ];

    const py = runOracle(homeDir, ops);

    // Compare pending_verification cases (0..6)
    for (let i = 0; i <= 6; i++) {
      const op = ops[i]!;
      const ts = pendingVerification({
        landingRange: op["landing"] as readonly [string | null, string],
        rows: op["rows"] as Row[],
        accepted: [],
        options: OPTIONS,
        rebaseErrors: new Map(),
        qualifies: (row) => row.relation !== "same-family" && Boolean(op["qualify"]),
        authorFor: () => (op["has_author"] ? { model: "impl-a", role: "implementer" } : null),
        coversGap: () => false,
      });
      assert.deepEqual(
        ["ok", ts.pending.map((r) => r.run_id), ts.missingScope ? [...ts.missingScope] : null],
        py[i],
        `pending op ${i}`,
      );
    }

    // Compare _landing_rows (7..8)
    for (const i of [7, 8]) {
      const op = ops[i]!;
      const entries = Array.from(reviewEntries(ledger, { events: ["review-round"], strict: true, validate: true }));
      const tsRows = landingRows({
        entries,
        ref: REF,
        names: new Set(op["names"] as string[]),
        trustedNames: new Set(op["trusted_names"] as string[]),
        aliases: new Map(),
        options: OPTIONS,
        validate: true,
        legacy: false,
        holdOnly: Boolean(op["hold_only"]),
      });
      assert.deepEqual(["ok", tsRows.map((r) => r.run_id)], py[i], `landing_rows op ${i}`);
    }

    // Compare _budget_ready (9..10)
    const b9 = budgetReady(
      [round("b1", "clean", B0, H1, { dirty: true })],
      [[1, round("b1", "clean", B0, H2, { candidate_sha256: "abc", dirty: false })]],
      "b1",
      "rec",
    );
    assert.deepEqual(["ok", b9.ready.map((r) => [r.run_id, r.head, r.dirty])], py[9]);
    assert.throws(
      () => budgetReady([round("b1", "clean", B0, H1)], [[1, round("b1", "clean", B0, H1)]], "other", "rec-msg"),
      (err) => err instanceof LandingError && err.message === "rec-msg",
    );
    assert.deepEqual(py[10], ["error", "rec-msg"]);

    // Compare _hold_review_findings (11..12)
    const h11 = holdReviewFindings({
      a: { plan: false },
      inherited: [gap1],
      blocked: [gap1, round("b2", "findings", B0, H1)],
      capRecovery: "cap-rec",
      current: [B2, H3],
      verified: [],
      options: OPTIONS,
      full: false,
      chainPlan: null,
      rebasedResolutionAction: () => "rebased-action",
      recoveryCommands: () => [],
    });
    assert.deepEqual(["ok", h11.stop.rc, [[h11.stop.recorded, h11.stop.action, true]], [...h11.lines]], py[11]);

    const h12 = holdReviewFindings({
      a: { plan: false },
      inherited: [],
      blocked: [round("b2", "findings", B0, H1)],
      capRecovery: null,
      current: [B2, H3],
      verified: [],
      options: OPTIONS,
      full: false,
      chainPlan: null,
      rebasedResolutionAction: () => "rebased-action",
      recoveryCommands: () => [],
    });
    assert.deepEqual(["ok", h12.stop.rc, [[h12.stop.recorded, h12.stop.action, true]], [...h12.lines]], py[12]);

    // Compare valid_waiver (13..14)
    assert.deepEqual(["ok", validWaiver(waiver)], py[13]);
    assert.deepEqual(["ok", validWaiver({ ...waiver, base: B2.slice(0, 7) })], py[14]);
    assert.deepEqual(applicableApprovals([waiver], { waived_verification: { waiver } }), [waiver]);

    // Compare check_landing (15..17)
    const mkCheck = (base: string, rows: Row[], approvals: unknown[]) =>
      checkLandingVerification({
        a: { base, assets: "/tmp/assets.yaml", ref: REF },
        repoDir: "/tmp/repo",
        repo: REPO,
        ref: REF,
        assetsPath: "/tmp/assets.yaml",
        aliases: new Map(),
        refs: new Set([REF]),
        rows,
        accepted: [],
        options: { ...OPTIONS, allow_authorized_exception: true },
        rebaseErrors: new Map(),
        head: H3,
        clearing: false,
        approvals,
        qualifies: (row) => row.relation !== "same-family",
        authorFor: () => ({ model: "impl-a", role: "implementer" }),
        coversGap: () => false,
        committedScopeCommand: (ref, b, h) => `orch.py scope --ref ${ref} --base ${b} --head ${h}`,
        fixCommand: (b, h) => `orch.py review-round --base ${String(b)} --head ${String(h)}`,
      });
    const c15 = mkCheck(B2.slice(0, 7), [gap1, cleanFull], []);
    assert.equal(c15.kind, "hold");
    assert.equal((py[15] as unknown[])[1], 3);
    const c16 = mkCheck(B2.toUpperCase(), [gap1, cleanFull], []);
    assert.equal(c16.kind, "clear");
    assert.equal((py[16] as unknown[])[1], null);
    const c17 = mkCheck(B2, [gap1], [waiver]);
    assert.equal(c17.kind, "waived");
    assert.equal((py[17] as unknown[])[1], null);
    assert.equal((py[17] as unknown[])[4], true);
    assert.deepEqual([c17.line], (py[17] as unknown[])[3]);

    // Approved #1716 v2 difference + silent Defer leaves dir untouched (0 writes / lockfiles)
    const beforeFiles = readdirSync(dir).sort();
    const issueFinding: Recorded = {
      at: 0,
      ref: ISSUE,
      row: round("iss-1", "findings", B1, H1, { ref: ISSUE, finding_classes: { security: 1 } }),
    };
    const resolvedPr: Recorded = {
      at: 1,
      ref: REF,
      row: round("pr-1", "clean", B1, H2, { resolves: ["iss-1"] }),
    };
    const ev = landingReviewEvidence({
      a: { base: B1, head: H2, risk: "high", operation: "merge" },
      repoDir: dir,
      assetsPath: "/tmp/assets.yaml",
      clearing: false,
      full: false,
      prepared: null,
      savedReceipt: null,
      localTip: null,
      policy: {
        repo: REPO,
        ref: REF,
        aliases: new Map(),
        names: new Set([REPO]),
        trustedNames: new Set([REPO]),
        options: { ...OPTIONS, allow_authorized_exception: false },
        required: true,
        signal: "none",
        attestation: null,
        legacyItem: null,
        approvals: [],
        chainPlan: null,
      },
      capRecovery: null,
      limitRun: null,
      linked: {
        pr: [resolvedPr],
        issues: [issueFinding],
        independence: { authors: new Set(), verifies: () => false },
        fixCommand: (runs) => `orch.py review-round --resolves ${runs.join(",")}`,
      },
      ports: {
        readRows: () => [resolvedPr.row],
        authorRuns: () => new Set(),
        disqualifiedRuns: () => [],
        classifyResolutions: (r) => r.map((row, i) => ({ ...row, _cap_round: i + 1, _implementer_run: false })),
        checkedRangeDiffs: () => new Map(),
        landingReview: (r) => ({ reviews: r.map((row, i) => [i + 1, row] as const), head: H2, inheritedFindings: [], chain: {} }),
        qualifiesVerification: () => true,
        authorFor: () => ({ model: "impl-a", role: "implementer" }),
        coversGap: () => false,
        committedScopeCommand: () => "",
        fixCommand: () => "",
        rebasedResolutionAction: () => "",
        recoveryCommands: () => [],
      },
    });
    assert.equal(ev.kind, "evidence");

    // Silent defer check: adjudication_ids defers before any file/lockfile creation
    writeFileSync(ledger, JSON.stringify(round("a1", "clean", B0, H1, { adjudication_ids: ["x"] })) + "\n");
    assert.throws(
      () =>
        landingRows({
          entries: Array.from(reviewEntries(ledger, { events: ["review-round"], strict: true, validate: false })),
          ref: REF,
          names: new Set([REPO]),
          trustedNames: new Set([REPO]),
          aliases: new Map(),
          options: OPTIONS,
          validate: false,
          legacy: false,
          holdOnly: false,
        }),
      Defer,
    );
    assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
