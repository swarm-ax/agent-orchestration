// Differential process tests against real Python (`orch_landing_check.py` and
// `orch_review_verification.py`) for B7a P6a: `_landing_rows`, `_budget_ready`,
// `_hold_review_findings`, `pending_verification` (#1769 + short `--base` counterexample),
// `valid_waiver`, `applicable_approvals`, `#1716 v2` `linkedFindings`, and silent `Defer`.
// Uses only temp HOME and TMPDIR (never touches real `~/.config`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { reviewEntries } from "../review/ledger-read.ts";
import { holdReviewFindings, landingLinkedFindings } from "./review-findings.ts";
import { budgetReady, landingRows } from "./review-rows-gate.ts";
import { pendingVerification } from "./review-verification.ts";
import { applicableApprovals, validWaiver } from "./review-waiver.ts";

type Row = Readonly<Record<string, unknown>>;
const ROOT = resolve(import.meta.dirname, "../../../..");
const OPTIONS = {
  max_rounds: 3,
  stop_on_regression: false,
  after_cap_blocking: ["security"] as readonly string[],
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

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
rv = orch._sibling_module("orch_review_verification")

class Gate:
    def __init__(self):
        self.inputs, self.last_reason, self.calls, self.assets = {}, None, [], {}
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason
        self.calls.append([reason, action, record])
        return 3

def run_pending(op):
    orig = rv._covers_gap
    rv._covers_gap = lambda c, rd, ex, gap: False
    try:
        pending, missing = rv.pending_verification(
            core, op["repo_dir"], tuple(op["landing"]), op["rows"],
            [(n, r) for n, r in op["accepted"]],
            lambda row, prefix: row.get("relation") != "same-family" and op["qualify"],
            lambda b, h: ({"model": "impl-a", "role": "implementer"} if op["has_author"] else None),
            op["options"], {int(k): v for k, v in op["rebase_errors"].items()},
        )
        return ["ok", [r.get("run_id") for r in pending], list(missing) if missing else None]
    except ValueError as exc:
        return ["error", str(exc)]
    finally:
        rv._covers_gap = orig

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
    try:
        ready = lc._budget_ready(core, [dict(r) for r in op["rows"]], [(n, dict(r)) for n, r in op["accepted"]], op["limit_run"], op["recovery"])
        return ["ok", [[r.get("run_id"), r.get("head"), r.get("dirty")] for r in ready]]
    except ValueError as exc:
        return ["error", str(exc)]

def run_hold_findings(op):
    gate, out = Gate(), io.StringIO()
    inherited = [dict(r) for r in op["inherited"]]
    blocked = [inherited[i] if isinstance(i, int) else dict(i) for i in op["blocked"]]
    orig_full = core._FULL
    core._FULL = op["full"]
    inputs_mod = core._sibling_module("orch_review_inputs")
    cont_mod = core._sibling_module("orch_review_containment")
    orig_rebased, orig_rec = inputs_mod.rebased_resolution_action, cont_mod.recovery_commands
    inputs_mod.rebased_resolution_action = lambda *args, **kwargs: "rebased-action"
    cont_mod.recovery_commands = lambda *args, **kwargs: op["commands"]
    try:
        with contextlib.redirect_stdout(out):
            rc = lc._hold_review_findings(
                core, argparse.Namespace(plan=op["plan"]), "/tmp/repo", op["repo"], op["ref"],
                gate, blocked, inherited, op["cap_recovery"], tuple(op["current"]), [], op["options"],
            )
        return ["ok", rc, gate.calls, out.getvalue().splitlines()]
    finally:
        core._FULL, inputs_mod.rebased_resolution_action, cont_mod.recovery_commands = orig_full, orig_rebased, orig_rec

OPS = {
    "pending": run_pending, "landing_rows": run_landing_rows,
    "budget_ready": run_budget_ready, "hold_findings": run_hold_findings,
    "valid_waiver": lambda op: ["ok", bool(rv.valid_waiver(core, op["row"]))],
}
print(json.dumps([OPS[op["kind"]](op) for op in json.load(sys.stdin)]))
`;

function runOracle(homeDir: string, ops: readonly Record<string, unknown>[]): unknown[] {
  const proc = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      TMPDIR: process.env.TMPDIR ?? "/dev/shm",
      AO_NO_DAEMON: "1",
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      PYTHONIOENCODING: "utf-8",
    },
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as unknown[];
}

const round = (
  runId: string,
  result: string,
  base: string,
  head: string,
  extra: Row = {},
): Row => ({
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

void test("differential parity against real Python: pending_verification (#1769 + short --base), _landing_rows, _budget_ready, _hold_review_findings, valid_waiver, #1716 v2, and silent Defer", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/dev/shm", "ao-p6a-diff-"));
  const homeDir = join(dir, "home");
  const ledger = join(dir, "ledger.jsonl");
  try {
    const ledgerData: Row[] = [
      round("r1", "clean", B0, H1, { repo: "inferred-only" }),
      round("r2", "findings", B0, H1, { repo: "inferred-only", finding_classes: { security: 1 } }),
      round("r3", "clean", B0, H1, { repo: "inferred-only", unexecuted: ["tests"] }),
      round("r4", "clean", B0, H1, { repo: REPO }),
      round("r5", "clean", B0, H1, {
        repo: REPO,
        scope: "range-diff",
        old_base: "bad",
        old_head: H1,
      }),
    ];
    writeFileSync(ledger, ledgerData.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");

    const gap1 = round("g1", "findings", B0, H1, {
      finding_classes: { "follow-up": 1 },
      unexecuted: ["regression matrix"],
    });
    const gap2 = round("g2", "findings", B1, H2, {
      finding_classes: { "follow-up": 1 },
      unexecuted: ["native bridge"],
    });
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
    const mkPending = (
      landing: readonly [string, string],
      rows: readonly Row[],
      qualify = true,
      hasAuthor = true,
    ) => ({
      kind: "pending",
      repo_dir: dir,
      landing,
      rows,
      accepted: [],
      rebase_errors: {},
      qualify,
      has_author: hasAuthor,
      options: OPTIONS,
    });
    const mkHold = (
      inherited: readonly Row[],
      blocked: readonly unknown[],
      capRecovery: string | null,
      commands: readonly string[] = [],
    ) => ({
      kind: "hold_findings",
      repo: REPO,
      ref: REF,
      inherited,
      blocked,
      cap_recovery: capRecovery,
      current: [B2, H3],
      options: OPTIONS,
      full: false,
      plan: false,
      commands,
    });

    const ops: Record<string, unknown>[] = [
      mkPending([B2, H3], [gap1, gap2, cleanFull]),
      mkPending([B2.slice(0, 7), H3], [gap1, gap2, cleanFull]),
      mkPending([B2.slice(0, 12), H3], [gap1, cleanFull]),
      mkPending([B2, H3], [gap1, delta]),
      mkPending([B2, H3], [gap1, sameFam]),
      mkPending([B2, H3], [gap1, ownGap]),
      mkPending([B2, H3], [gap1, cleanFull], false, false),
      {
        kind: "landing_rows",
        ledger,
        repo: REPO,
        ref: REF,
        aliases: {},
        names: [REPO, "inferred-only"],
        trusted_names: [REPO],
        options: OPTIONS,
        strict: true,
        validate: true,
        legacy: false,
        hold_only: true,
      },
      {
        kind: "landing_rows",
        ledger,
        repo: REPO,
        ref: REF,
        aliases: {},
        names: [REPO],
        trusted_names: [REPO],
        options: OPTIONS,
        strict: true,
        validate: true,
        legacy: false,
        hold_only: false,
      },
      {
        kind: "budget_ready",
        rows: [round("b1", "clean", B0, H1, { dirty: true })],
        accepted: [[1, round("b1", "clean", B0, H2, { candidate_sha256: "abc", dirty: false })]],
        limit_run: "b1",
        recovery: "rec",
      },
      {
        kind: "budget_ready",
        rows: [round("b1", "clean", B0, H1)],
        accepted: [[1, round("b1", "clean", B0, H1)]],
        limit_run: "other",
        recovery: "rec-msg",
      },
      mkHold([gap1], [0, round("b2", "findings", B0, H1)], "cap-rec"),
      mkHold([], [round("b2", "findings", B0, H1)], null),
      mkHold([gap1], [], null, ["orch.py review-round --ref r"]),
      { kind: "valid_waiver", row: waiver },
      { kind: "valid_waiver", row: { ...waiver, base: B2.slice(0, 7) } },
      { kind: "valid_waiver", row: { ...waiver, ref: "https://github.com/org/example/pull/42" } },
    ];
    const py = runOracle(homeDir, ops);

    for (let i = 0; i <= 6; i++) {
      const op = ops[i];
      if (op === undefined) continue;
      const hasAuthor = op["has_author"] === true;
      const ts = pendingVerification({
        landingRange: op["landing"] as readonly [string | null, string],
        rows: op["rows"] as Row[],
        accepted: [],
        options: OPTIONS,
        rebaseErrors: new Map(),
        qualifies: (row) => row.relation !== "same-family" && op["qualify"] === true,
        authorFor: () => (hasAuthor ? { model: "impl-a", role: "implementer" } : null),
        coversGap: () => false,
      });
      assert.deepEqual(
        ["ok", ts.pending.map((r) => r.run_id), ts.missingScope ? [...ts.missingScope] : null],
        py[i],
        `pending op ${i}`,
      );
    }

    for (const i of [7, 8]) {
      const op = ops[i];
      if (op === undefined) continue;
      const entries = Array.from(
        reviewEntries(ledger, { events: ["review-round"], strict: true, validate: true }),
      );
      const tsRows = landingRows({
        entries,
        ref: REF,
        names: new Set(op["names"] as string[]),
        trustedNames: new Set(op["trusted_names"] as string[]),
        aliases: new Map(),
        options: OPTIONS,
        validate: true,
        legacy: false,
        holdOnly: op["hold_only"] === true,
      });
      assert.deepEqual(["ok", tsRows.map((r) => r.run_id)], py[i], `landing_rows op ${i}`);
    }

    const b9 = budgetReady(
      [round("b1", "clean", B0, H1, { dirty: true })],
      [[1, round("b1", "clean", B0, H2, { candidate_sha256: "abc", dirty: false })]],
      "b1",
      "rec",
    );
    assert.deepEqual(["ok", b9.ready.map((r) => [r.run_id, r.head, r.dirty])], py[9]);
    assert.throws(
      () =>
        budgetReady(
          [round("b1", "clean", B0, H1)],
          [[1, round("b1", "clean", B0, H1)]],
          "other",
          "rec-msg",
        ),
      (err) => err instanceof Error && err.message === "rec-msg",
    );
    assert.deepEqual(py[10], ["error", "rec-msg"]);

    const holdOpts = {
      a: { plan: false },
      current: [B2, H3] as readonly [string, string],
      verified: [] as readonly Row[],
      options: OPTIONS,
      full: false,
      chainPlan: null,
      rebasedResolutionAction: () => "rebased-action",
    };
    const h11 = holdReviewFindings({
      ...holdOpts,
      inherited: [gap1],
      blocked: [gap1, round("b2", "findings", B0, H1)],
      capRecovery: "cap-rec",
      recoveryCommands: () => [],
    });
    assert.deepEqual(
      ["ok", h11.stop.rc, [[h11.stop.recorded, h11.stop.action, true]], [...h11.lines]],
      py[11],
    );
    const h12 = holdReviewFindings({
      ...holdOpts,
      inherited: [],
      blocked: [round("b2", "findings", B0, H1)],
      capRecovery: null,
      recoveryCommands: () => [],
    });
    assert.deepEqual(
      ["ok", h12.stop.rc, [[h12.stop.recorded, h12.stop.action, true]], [...h12.lines]],
      py[12],
    );
    const h13 = holdReviewFindings({
      ...holdOpts,
      inherited: [gap1],
      blocked: [],
      capRecovery: null,
      recoveryCommands: () => [{ text: "orch.py review-round --ref r" }],
    });
    assert.deepEqual(
      ["ok", h13.stop.rc, [[h13.stop.recorded, h13.stop.action, true]], [...h13.lines]],
      py[13],
    );

    assert.deepEqual(["ok", validWaiver(waiver)], py[14]);
    assert.deepEqual(["ok", validWaiver({ ...waiver, base: B2.slice(0, 7) })], py[15]);
    assert.deepEqual(
      ["ok", validWaiver({ ...waiver, ref: "https://github.com/org/example/pull/42" })],
      py[16],
    );
    assert.deepEqual(applicableApprovals([waiver], { waived_verification: { waiver } }), [waiver]);

    const beforeFiles = readdirSync(dir).sort();
    const issueFinding = {
      at: 0,
      ref: "issue-7",
      row: round("iss-1", "findings", B1, H1, { ref: "issue-7", finding_classes: { security: 1 } }),
    };
    const resolvedPr = {
      at: 1,
      ref: "pr-42",
      row: round("pr-1", "clean", B1, H2, { ref: "pr-42", resolves: ["iss-1"] }),
    };
    const cleared = landingLinkedFindings({
      a: { base: B1 },
      head: H2,
      options: OPTIONS,
      pr: [resolvedPr],
      issues: [issueFinding],
      independence: { authors: new Set(), verifies: () => false },
      fixCommand: (runs) => `orch.py review-round --resolves ${runs.join(",")}`,
    });
    assert.equal(cleared.kind, "clear");

    writeFileSync(
      ledger,
      JSON.stringify(round("a1", "clean", B0, H1, { adjudication_ids: ["x"] })) + "\n",
    );
    assert.throws(
      () =>
        landingRows({
          entries: Array.from(
            reviewEntries(ledger, { events: ["review-round"], strict: true, validate: false }),
          ),
          ref: REF,
          names: new Set([REPO]),
          trustedNames: new Set([REPO]),
          aliases: new Map(),
          options: OPTIONS,
          validate: false,
          legacy: false,
          holdOnly: false,
        }),
      (err) => err instanceof Error && err.constructor.name === "Defer",
    );
    assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
