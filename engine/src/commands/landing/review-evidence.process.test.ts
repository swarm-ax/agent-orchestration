// Differential process tests against real Python (`orch_landing_check.py`,
// `orch_review_range_evidence.py`, and `orch_review_verification.py`) for B7a P6a:
// 3,200 seeded ops across `pendingVerification`, `landingRows`, `budgetReady`,
// `reviewDecisions`, `holdReviewFindings`, `validWaiver`, and `applicableApprovals`,
// plus explicit short `--base` counterexamples, `#1716 v2` `linkedFindings`, and silent `Defer`.
// Uses only temp HOME and TMPDIR (never touches real `~/.config`).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { reviewEntries } from "../review/ledger-read.ts";
import { holdReviewFindings, landingLinkedFindings } from "./review-findings.ts";
import { budgetReady, landingRows, reviewDecisions } from "./review-rows-gate.ts";
import { pendingVerification } from "./review-verification.ts";
import { applicableApprovals, validWaiver } from "./review-waiver.ts";

type Row = Readonly<Record<string, unknown>>;
type Entries = ReturnType<
  typeof Array.from<ReturnType<typeof reviewEntries> extends Iterable<infer T> ? T : never>
>;
const ROOT = resolve(import.meta.dirname, "../../../..");
const tempDir = (): string =>
  [process.env.TMPDIR, process.env.TMP, process.env.TEMP].find(
    (value): value is string => value !== undefined && value !== "",
  ) ?? "/tmp";
const BASES = ["0".repeat(40), "1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
const HEADS = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)] as const;
const REFS = ["github.com/org/example#42", "PR-42", "  PR-42  "] as const;
const RESULTS = ["clean", "findings", "regression", "design-gap"] as const;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc, rv = orch._sibling_module("orch_landing_check"), orch._sibling_module("orch_review_verification")

class Gate:
    def __init__(self): self.inputs, self.last_reason, self.calls, self.assets = {}, None, [], {}
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason; self.calls.append([reason, action, record]); return 3

def run_pending(op):
    covers = set(tuple(p) for p in op["covers"])
    orig = rv._covers_gap
    rv._covers_gap = lambda c, rd, ex, gap: (
        isinstance(ex[0], str) and isinstance(ex[1], str)
        and bool(core.COMMIT_SHA.fullmatch(ex[0])) and bool(core.COMMIT_SHA.fullmatch(ex[1]))
        and (ex[0], ex[1], gap.get("base"), gap.get("head")) in covers
    )
    try:
        pending, missing = rv.pending_verification(
            core, op["repo_dir"], tuple(op["landing"]), op["rows"], [(n, r) for n, r in op["accepted"]],
            lambda row, prefix: row.get("relation") != "same-family" and op["qualify"],
            lambda b, h: ({"model": "impl-a", "role": "implementer"} if op["has_author"] else None),
            op["options"], {int(k): v for k, v in op["rebase_errors"].items()},
        )
        return ["ok", [r.get("run_id") for r in pending], list(missing) if missing else None]
    except ValueError as exc: return ["error", str(exc)]
    finally: rv._covers_gap = orig

def run_landing_rows(op):
    p = types.SimpleNamespace(ledger_path=op["ledger"], repo=op["repo"], ref=op["ref"], aliases=op["aliases"],
        trusted_names=set(op["trusted_names"]), options=op["options"], required=op["validate"])
    try: return ["ok", [r.get("run_id") for r in lc._landing_rows(core, p, op["strict"], set(op["names"]), legacy=op["legacy"], hold_only=op["hold_only"])]]
    except ValueError as exc: return ["error", str(exc)]

def run_budget_ready(op):
    try:
        r = lc._budget_ready(core, [dict(x) for x in op["rows"]], [(n, dict(x)) for n, x in op["accepted"]], op["limit_run"], op["recovery"])
        return ["ok", [[x.get("run_id"), x.get("head"), x.get("dirty")] for x in r]]
    except ValueError as exc: return ["error", str(exc)]

def run_hold_findings(op):
    gate, out, inh = Gate(), io.StringIO(), [dict(r) for r in op["inherited"]]
    blk = [inh[i] if isinstance(i, int) else dict(i) for i in op["blocked"]]
    cg = core._capped.__globals__
    orig_full, cg["_FULL"] = cg["_FULL"], op["full"]
    im, cm = core._sibling_module("orch_review_inputs"), core._sibling_module("orch_review_containment")
    orig_rb, orig_rc = im.rebased_resolution_action, cm.recovery_commands
    im.rebased_resolution_action, cm.recovery_commands = (lambda *a, **k: "rebased-action"), (lambda *a, **k: op["commands"])
    try:
        with contextlib.redirect_stdout(out):
            rc = lc._hold_review_findings(core, argparse.Namespace(plan=op["plan"]), "/tmp/repo", op["repo"], op["ref"],
                gate, blk, inh, op["cap_recovery"], tuple(op["current"]), [], op["options"])
        return ["ok", rc, gate.calls, out.getvalue().splitlines()]
    finally: cg["_FULL"], im.rebased_resolution_action, cm.recovery_commands = orig_full, orig_rb, orig_rc

OPS = {
    "pending": run_pending, "landing_rows": run_landing_rows, "budget_ready": run_budget_ready,
    "review_decisions": lambda op: ["ok", [n for n, _ in core._review_ranges._review_decisions(core, [(n, r) for n, r in op["reviews"]], op["options"])[0]], [r.get("run_id") for r in core._review_ranges._review_decisions(core, [(n, r) for n, r in op["reviews"]], op["options"])[1]]],
    "hold_findings": run_hold_findings,
    "valid_waiver": lambda op: ["ok", bool(rv.valid_waiver(core, op["row"]))],
    "applicable_approvals": lambda op: ["ok", rv.applicable_approvals(op["approvals"], op["inputs"])],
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
      TMPDIR: tempDir(),
      AO_NO_DAEMON: "1",
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      PYTHONIOENCODING: "utf-8",
    },
    input: JSON.stringify(ops),
    maxBuffer: 128 * 1024 * 1024,
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as unknown[];
}

const mkRound = (
  runId: string,
  result: string,
  base: string,
  head: string,
  extra: Row = {},
): Row => ({
  event: "review-round",
  run_id: runId,
  repo: "example",
  ref: REFS[0],
  base,
  head,
  dirty: false,
  result,
  evidence: ["ok"],
  role: "reviewer",
  relation: "cross-family",
  ...extra,
});
const pick = <T>(rng: () => number, items: readonly T[]): T =>
  items[Math.floor(rng() * items.length)] as T;
const makeOptions = (rng: () => number) => ({
  max_rounds: 1 + Math.floor(rng() * 4),
  stop_on_regression: rng() < 0.5,
  after_cap_blocking: (rng() < 0.5 ? ["security"] : ["security", "bug"]) as readonly string[],
  block_followups_before_cap: rng() < 0.5,
  round_counting: rng() < 0.5 ? "patch" : "review",
});

function buildPendingOps(rng: () => number, dir: string, count: number): Record<string, unknown>[] {
  const ops: Record<string, unknown>[] = [];
  for (let i = 0; i < count; i++) {
    const [bGap, hGap, bLand, hLand] = [
      pick(rng, BASES),
      pick(rng, HEADS),
      pick(rng, BASES),
      pick(rng, HEADS),
    ];
    const landBase = [bLand, bLand.slice(0, 7), bLand.slice(0, 12), bLand, null][i % 5] ?? null;
    const rows: Row[] = [
      mkRound(`g${i}`, rng() < 0.5 ? "findings" : "clean", bGap, hGap, {
        finding_classes: { "follow-up": 1 },
        unexecuted: ["matrix"],
      }),
    ];
    const accepted: [number, Row][] = [];
    const rebaseErrors: Record<string, string> = {};
    const covers: (string | null)[][] = [];
    for (let j = 0; j < 1 + Math.floor(rng() * 3); j++) {
      const [b, h] = [
        rng() < 0.5 ? bLand : pick(rng, BASES),
        rng() < 0.5 ? hLand : pick(rng, HEADS),
      ];
      const extra: Record<string, unknown> = {
        relation: rng() < 0.2 ? "same-family" : "cross-family",
        _implementer_run: rng() < 0.15,
      };
      if (rng() < 0.2) extra.delta_from = pick(rng, HEADS);
      if (rng() < 0.15) extra.unexecuted = ["extra"];
      if (rng() < 0.25) extra.resolves = [`g${i}`];
      const row = mkRound(`c${i}_${j}`, rng() < 0.7 ? "clean" : "findings", b, h, extra);
      rows.push(row);
      if (rng() < 0.35 && !Object.hasOwn(extra, "unexecuted")) accepted.push([rows.length, row]);
      if (rng() < 0.1) rebaseErrors[String(rows.length)] = "bad";
      if (rng() < 0.3) covers.push([b, h, bGap, hGap]);
      if (rng() < 0.3 && landBase !== null) covers.push([landBase, hLand, b, h]);
    }
    ops.push({
      kind: "pending",
      repo_dir: dir,
      landing: [landBase, hLand],
      rows,
      accepted,
      rebase_errors: rebaseErrors,
      covers,
      qualify: rng() < 0.75,
      has_author: rng() < 0.6,
      options: makeOptions(rng),
    });
  }
  return ops;
}

function buildRowsAndBudgetOps(
  rng: () => number,
  ledgers: readonly string[],
): Record<string, unknown>[] {
  const ops: Record<string, unknown>[] = [];
  for (let i = 0; i < 500; i++) {
    const legacy = rng() < 0.4;
    ops.push({
      kind: "landing_rows",
      ledger: pick(rng, ledgers),
      repo: "example",
      ref: legacy ? "PR-42" : REFS[0],
      aliases: rng() < 0.5 ? { "alias-old": "example" } : {},
      names: rng() < 0.5 ? ["example", "other-repo"] : ["example"],
      trusted_names: ["example"],
      options: makeOptions(rng),
      strict: rng() < 0.7,
      validate: rng() < 0.5,
      legacy,
      hold_only: rng() < 0.5,
    });
  }
  for (let i = 0; i < 400; i++) {
    const r1 = mkRound("r1", "clean", BASES[0], HEADS[0], { dirty: rng() < 0.5 });
    const r2 = mkRound("r2", "clean", BASES[1], HEADS[1]);
    const bind1 =
      rng() < 0.5 ? { ...r1, candidate_sha256: "abc", head: HEADS[2], dirty: false } : r1;
    const bind2 = rng() < 0.4 ? { ...r2, _manifest_bound: true, head: HEADS[3], dirty: false } : r2;
    const accepted: [number, Row][] =
      rng() < 0.2
        ? []
        : rng() < 0.5
          ? [[1, bind1]]
          : [
              [1, bind1],
              [2, bind2],
            ];
    ops.push({
      kind: "budget_ready",
      rows: [r1, r2],
      accepted,
      limit_run: pick(rng, [null, "", "r1", "r2", "missing"]),
      recovery: "recover-budget",
    });
  }
  for (let i = 0; i < 400; i++) {
    const reviews: [number, Row][] = Array.from({ length: 1 + Math.floor(rng() * 4) }, (_, idx) => {
      const fc = pick(rng, [undefined, { "follow-up": 1 }, { security: 1 }, { bug: 1 }]);
      return [
        idx + 1,
        mkRound(`d${idx}`, pick(rng, RESULTS), BASES[0], HEADS[0], {
          _implementer_run: rng() < 0.3,
          ...(fc === undefined ? {} : { finding_classes: fc }),
        }),
      ];
    });
    ops.push({ kind: "review_decisions", reviews, options: makeOptions(rng) });
  }
  return ops;
}

function buildFindingsAndWaiverOps(rng: () => number): Record<string, unknown>[] {
  const ops: Record<string, unknown>[] = [];
  for (let i = 0; i < 400; i++) {
    const [nInh, nBlk] = [
      i % 10 === 0 ? 13 : Math.floor(rng() * 4),
      i % 10 === 1 ? 14 : Math.floor(rng() * 4),
    ];
    const inherited: Row[] = Array.from({ length: nInh }, (_, j) => {
      const dirty = rng() < 0.4;
      return mkRound(`ih${j}`, "findings", pick(rng, BASES), pick(rng, HEADS), {
        dirty,
        ...(dirty && rng() < 0.5 ? { _landing_target: [BASES[1], HEADS[2]] } : {}),
      });
    });
    const blocked: unknown[] = Array.from({ length: nBlk }, (_, j) =>
      j === 0 && nInh > 0 && rng() < 0.4
        ? 0
        : mkRound(`bk${j}`, "findings", pick(rng, BASES), pick(rng, HEADS)),
    );
    if (inherited.length === 0 && blocked.length === 0)
      blocked.push(mkRound("bk0", "findings", BASES[0], HEADS[0]));
    ops.push({
      kind: "hold_findings",
      repo: "example",
      ref: REFS[0],
      inherited,
      blocked,
      cap_recovery: rng() < 0.25 ? "cap-rec" : null,
      current: [BASES[2], HEADS[3]],
      options: makeOptions(rng),
      full: rng() < 0.4,
      plan: false,
      commands: rng() < 0.5 ? ["orch.py review-round --ref r"] : [],
    });
  }
  const refs = [
    REFS[0],
    "PR-42",
    "org/example#42",
    "https://github.com/org/example/pull/42",
    "bad ref",
  ];
  for (let i = 0; i < 400; i++) {
    const row: Record<string, unknown> = {
      repo: pick(rng, ["example", "..", "bad/repo"]),
      ref: pick(rng, refs),
      base: pick(rng, [BASES[0], BASES[0].slice(0, 7), BASES[0].toUpperCase(), "bad"]),
      head: pick(rng, [HEADS[0], HEADS[0].slice(0, 8)]),
      approval: pick(rng, ["https://example.invalid/w/1", "not-a-url", ""]),
    };
    if (rng() < 0.5) row.verification = pick(rng, [["smoke"], [], [123], "str"]);
    if (rng() < 0.15) row.extra = "x";
    ops.push({ kind: "valid_waiver", row });
  }
  const w1 = {
    repo: "example",
    ref: REFS[0],
    base: BASES[0],
    head: HEADS[0],
    approval: "https://e.invalid/1",
    verification: ["a"],
  };
  const w2 = {
    repo: "example",
    ref: REFS[0],
    base: BASES[1],
    head: HEADS[1],
    approval: "https://e.invalid/2",
    verification: ["b"],
  };
  const plain = {
    repo: "example",
    ref: REFS[0],
    base: BASES[0],
    head: HEADS[0],
    approval: "https://e.invalid/3",
  };
  for (let i = 0; i < 400; i++) {
    const waived = pick(rng, [
      undefined,
      { ...w1, verification: ["a"] },
      { ...w2, verification: ["b"] },
    ]);
    ops.push({
      kind: "applicable_approvals",
      approvals: rng() < 0.1 ? "not-a-list" : [w1, w2, plain, "scalar"],
      inputs: waived === undefined ? {} : { waived_verification: { waiver: waived } },
    });
  }
  return ops;
}

function checkOp(
  op: Record<string, unknown>,
  expected: unknown,
  idx: number,
  cached: ReadonlyMap<string, Entries>,
): void {
  const kind = op["kind"] as string;
  if (kind === "pending") {
    const covers = new Set((op["covers"] as (string | null)[][]).map((p) => JSON.stringify(p)));
    const hasAuthor = op["has_author"] === true;
    const ts = pendingVerification({
      landingRange: op["landing"] as readonly [string | null, string],
      rows: op["rows"] as Row[],
      accepted: op["accepted"] as readonly (readonly [number, Row])[],
      options: op["options"] as Parameters<typeof pendingVerification>[0]["options"],
      rebaseErrors: new Map(
        Object.entries(op["rebase_errors"] as Record<string, string>).map(([k, v]) => [
          Number(k),
          v,
        ]),
      ),
      qualifies: (row) => row.relation !== "same-family" && op["qualify"] === true,
      authorFor: () => (hasAuthor ? { model: "impl-a", role: "implementer" } : null),
      coversGap: (ex, gap) =>
        covers.has(JSON.stringify([ex[0], ex[1], gap.base ?? null, gap.head ?? null])),
    });
    assert.deepEqual(
      ["ok", ts.pending.map((r) => r.run_id), ts.missingScope ? [...ts.missingScope] : null],
      expected,
      `pending #${idx}`,
    );
  } else if (kind === "landing_rows") {
    const tsRows = landingRows({
      entries: cached.get(op["ledger"] as string) ?? [],
      ref: op["ref"] as string,
      names: new Set(op["names"] as string[]),
      trustedNames: new Set(op["trusted_names"] as string[]),
      aliases: new Map(Object.entries(op["aliases"] as Record<string, string>)),
      options: op["options"] as Parameters<typeof landingRows>[0]["options"],
      validate: op["validate"] === true,
      legacy: op["legacy"] === true,
      holdOnly: op["hold_only"] === true,
    });
    assert.deepEqual(["ok", tsRows.map((r) => r.run_id)], expected, `landing_rows #${idx}`);
  } else if (kind === "budget_ready") {
    let got: unknown;
    try {
      const r = budgetReady(
        op["rows"] as Row[],
        op["accepted"] as readonly (readonly [number, Row])[],
        op["limit_run"] as string | null,
        op["recovery"] as string | null,
      );
      got = ["ok", r.ready.map((x) => [x.run_id, x.head, x.dirty])];
    } catch (err) {
      got = ["error", (err as Error).message];
    }
    assert.deepEqual(got, expected, `budget_ready #${idx}`);
  } else if (kind === "review_decisions") {
    const d = reviewDecisions(
      op["reviews"] as readonly (readonly [number, Row])[],
      op["options"] as Parameters<typeof reviewDecisions>[1],
    );
    assert.deepEqual(
      ["ok", d.accepted.map(([n]) => n), d.blocked.map((r) => r.run_id)],
      expected,
      `review_decisions #${idx}`,
    );
  } else if (kind === "hold_findings") {
    const inherited = op["inherited"] as Row[];
    const blocked = (op["blocked"] as unknown[]).map((x) =>
      typeof x === "number" ? (inherited[x] as Row) : (x as Row),
    );
    const h = holdReviewFindings({
      a: { plan: op["plan"] },
      inherited,
      blocked,
      capRecovery: op["cap_recovery"] as string | null,
      current: op["current"] as readonly [string | null, string],
      verified: [],
      options: op["options"] as Parameters<typeof holdReviewFindings>[0]["options"],
      full: op["full"] === true,
      chainPlan: null,
      rebasedResolutionAction: () => "rebased-action",
      recoveryCommands: () => (op["commands"] as string[]).map((text) => ({ text })),
    });
    assert.deepEqual(
      ["ok", h.stop.rc, [[h.stop.recorded, h.stop.action, true]], [...h.lines]],
      expected,
      `hold_findings #${idx}`,
    );
  } else if (kind === "valid_waiver") {
    assert.deepEqual(["ok", validWaiver(op["row"])], expected, `valid_waiver #${idx}`);
  } else if (kind === "applicable_approvals") {
    assert.deepEqual(
      ["ok", applicableApprovals(op["approvals"], op["inputs"] as Row)],
      expected,
      `applicable_approvals #${idx}`,
    );
  }
}

void test("3,200 op seeded differential parity against real Python + #1716 v2 + silent Defer", () => {
  const dir = mkdtempSync(join(tempDir(), "ao-p6a-3k-"));
  try {
    const [ledgerA, ledgerB] = [join(dir, "a.jsonl"), join(dir, "b.jsonl")];
    const rowsA: Row[] = [
      mkRound("r1", "clean", BASES[0], HEADS[0], { repo: "other-repo" }),
      mkRound("r2", "findings", BASES[0], HEADS[0], {
        repo: "other-repo",
        finding_classes: { security: 1 },
      }),
      mkRound("r3", "clean", BASES[0], HEADS[0], { repo: "other-repo", unexecuted: ["tests"] }),
      mkRound("r4", "clean", BASES[0], HEADS[0], { repo: "alias-old" }),
      mkRound("r5", "clean", BASES[0], HEADS[0], {
        scope: "range-diff",
        old_base: "bad",
        old_head: HEADS[0],
      }),
    ];
    const rowsB: Row[] = [
      mkRound("l1", "clean", BASES[0], HEADS[0], { ref: "  PR-42  " }),
      mkRound("l2", "findings", BASES[0], HEADS[0], {
        ref: "PR-42",
        repo: "other-repo",
        finding_classes: { bug: 1 },
      }),
    ];
    writeFileSync(ledgerA, rowsA.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeFileSync(ledgerB, rowsB.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const cached = new Map<string, Entries>([
      [
        ledgerA,
        Array.from(
          reviewEntries(ledgerA, { events: ["review-round"], strict: true, validate: true }),
        ),
      ],
      [
        ledgerB,
        Array.from(
          reviewEntries(ledgerB, { events: ["review-round"], strict: true, validate: true }),
        ),
      ],
    ]);
    const rng = mulberry32(0x617b7a06);
    const ops = [
      ...buildPendingOps(rng, dir, 700),
      ...buildRowsAndBudgetOps(rng, [ledgerA, ledgerB]),
      ...buildFindingsAndWaiverOps(rng),
    ];
    assert.equal(ops.length, 3200);
    const py = runOracle(join(dir, "home"), ops);
    for (const [i, op] of ops.entries()) checkOp(op, py[i], i, cached);

    const beforeFiles = readdirSync(dir).sort();
    const issueFinding = {
      at: 0,
      ref: "issue-7",
      row: mkRound("iss-1", "findings", BASES[1], HEADS[0], {
        ref: "issue-7",
        finding_classes: { security: 1 },
      }),
    };
    const resolvedPr = {
      at: 1,
      ref: "pr-42",
      row: mkRound("pr-1", "clean", BASES[1], HEADS[1], { ref: "pr-42", resolves: ["iss-1"] }),
    };
    const opts = { max_rounds: 3, stop_on_regression: false, after_cap_blocking: ["security"] };
    assert.equal(
      landingLinkedFindings({
        a: { base: BASES[1] },
        head: HEADS[1],
        options: opts,
        pr: [resolvedPr],
        issues: [issueFinding],
        independence: { authors: new Set(), verifies: () => false },
        fixCommand: (runs) => `orch.py review-round --resolves ${runs.join(",")}`,
      }).kind,
      "clear",
    );
    writeFileSync(
      ledgerA,
      JSON.stringify(mkRound("a1", "clean", BASES[0], HEADS[0], { adjudication_ids: ["x"] })) +
        "\n",
    );
    assert.throws(
      () =>
        landingRows({
          entries: Array.from(
            reviewEntries(ledgerA, { events: ["review-round"], strict: true, validate: false }),
          ),
          ref: REFS[0],
          names: new Set(["example"]),
          trustedNames: new Set(["example"]),
          aliases: new Map(),
          options: opts,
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
