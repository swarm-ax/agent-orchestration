import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { LedgerAccessError, reviewEntries, type Entry } from "../review/ledger-read.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import {
  collectLinkedRounds,
  evaluateLinkedFindings,
  LandingAdviceError,
  landingReviewEvidence,
  type EvidenceProjection,
} from "./entry-p6b.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const tempDir = (): string =>
  [process.env.TMPDIR, process.env.TMP, process.env.TEMP].find(
    (value): value is string => value !== undefined && value !== "",
  ) ?? "/tmp";
const BASES = ["0".repeat(40), "1".repeat(40)] as const;
const HEADS = ["a".repeat(40), "b".repeat(40)] as const;
const REF = "github.com/org/example#42";
type Op = Record<string, unknown>;
type EvOpts = Parameters<typeof landingReviewEvidence>[0]["policy"]["options"];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)] as T;
const mkOpts = (rng: () => number) => ({
  max_rounds: 1 + Math.floor(rng() * 4),
  stop_on_regression: rng() < 0.5,
  after_cap_blocking: (rng() < 0.5 ? ["security"] : ["security", "bug"]) as readonly string[],
  block_followups_before_cap: rng() < 0.5,
  round_counting: rng() < 0.5 ? "patch" : "review",
  allow_authorized_exception: rng() < 0.5,
});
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
const yamlOf = (obj: unknown): YamlMap => parseYaml(JSON.stringify(obj)) as YamlMap;

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc, ie = orch._sibling_module("orch_landing_check"), orch._sibling_module("orch_identity_scope_io")
rp, sr, pl = orch._sibling_module("orch_review_policy"), orch._sibling_module("orch_identity_shadow_router"), orch._sibling_module("orch_review_plan")
class Gate:
    def __init__(self, assets=None): self.inputs, self.last_reason, self.calls, self.assets = None, None, [], assets or {}
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason; self.calls.append([reason, action, record])
        if action is not None: core._action(action)
        return 3
def run_evidence(op):
    assets = {"preferences": {"review": {"chain_plan": op["chain_plan"]}}} if op["chain_plan"] else {}
    gate, out, a = Gate(assets), io.StringIO(), argparse.Namespace(**op["a"])
    pf = types.SimpleNamespace(gate=gate, prepared=None, repo_dir=op["repo_dir"], item=(types.SimpleNamespace(ref=op["item_ref"]) if op["item_ref"] else None),
        local_tip=None, local_remote=None, target_tip=None, clearing=op["clearing"], replay=a, catalog_path="/tmp/cat.yaml", assets_path=op["default_assets"])
    pol = types.SimpleNamespace(repo=op["repo"], ref=op["ref"], fixed_repo=False, names=set(op["names"]), trusted_names=set(op["trusted_names"]),
        aliases=op["aliases"], options=op["options"], required=op["required"], signal=op["signal"], attestation=None, legacy_item=None, assets=assets,
        approval_assets=({"preferences": {"review": {"authorized_exceptions": op["approvals"]}}} if op["approvals"] is not None else {}),
        ledger_path=op["ledger"], parsed={}, now=None)
    cg, im, cm = core._capped.__globals__, core._sibling_module("orch_review_inputs"), core._sibling_module("orch_review_containment")
    saved = (cg["_FULL"], core.def_assets, core._review_author_runs, rp.disqualified_runs, core._landing_review, core._checked_range_diffs, sr.ensure_bundle, sr.observe_rows, core._review_deltas._contained_fix_qualifier, pl.review_advisory, im.rebased_resolution_action, cm.recovery_commands, core._review_checkout_ref)
    cg["_FULL"], core.def_assets = op["full"], (lambda: op["default_assets"])
    core._review_author_runs, rp.disqualified_runs = (lambda *x, **k: set(op["author_runs"])), (lambda *x, **k: list(op["disqualified_runs"]))
    core._checked_range_diffs, sr.observe_rows, core._review_checkout_ref = (lambda *x, **k: (None, {})), (lambda *x, **k: None), (lambda rd, r: op["ref"])
    core._review_deltas._contained_fix_qualifier = lambda *x, **k: (lambda row, prefix: row.get("relation") != "same-family")
    pl.review_advisory, im.rebased_resolution_action, cm.recovery_commands = (lambda *x, **k: None), (lambda *x, **k: "rebased-action"), (lambda *x, **k: ["orch.py review-round --ref r"])
    if op["proj"] is not None:
        p = op["proj"]
        snap = types.SimpleNamespace(request=types.SimpleNamespace(target=p["target"]), unresolved_items=[1] if p["unresolved"] else [], same_items=[1] if p["same"] else [], candidates=[types.SimpleNamespace(entry=types.SimpleNamespace(cap_decision=p["has_cap"]))])
        sr.ensure_bundle = lambda *x, **k: types.SimpleNamespace(snapshot=snap)
    else: sr.ensure_bundle = lambda *x, **k: None
    def fake_lr(a_, rd_, cl_, opts_, **kw):
        if op["lr_error"] == "os": raise OSError("disk")
        if op["lr_error"] == "advice": raise ValueError(pl.Advice("missing full review", "step-a", "step-b"))
        if op["lr_error"] == "value": raise ValueError("stale review")
        return [(n, dict(r, candidate_sha256="abc", head=op["head"], dirty=False) if op["bind"] else r) for n, r in enumerate(cl_, 1)], op["head"], []
    core._landing_review = fake_lr
    try:
        with contextlib.redirect_stdout(out): res = lc._landing_review_evidence(core, a, pf, pol, op["cap_recovery"])
        lines = out.getvalue().splitlines()
        if isinstance(res, int):
            act = next((l[8:] for l in reversed(lines) if l.startswith("action: ")), None)
            return ["hold", res, (gate.calls[-1][0] if gate.calls else None), gate.last_reason, act, getattr(a, "_landing_recovery", None), [l for l in lines if not l.startswith("action: ")]]
        return ["evidence", res.head, [r.get("run_id") for r in res.rows], [r.get("run_id") for r in res.ready], [r.get("run_id") for r in res.disclosure_rows], res.available, lines]
    finally:
        cg["_FULL"], core.def_assets, core._review_author_runs, rp.disqualified_runs, core._landing_review, core._checked_range_diffs, sr.ensure_bundle, sr.observe_rows, core._review_deltas._contained_fix_qualifier, pl.review_advisory, im.rebased_resolution_action, cm.recovery_commands, core._review_checkout_ref = saved
OPS = {"evidence": run_evidence, "issue_blockers": lambda op: ["ok", [r.get("run_id") for r in op["rows"] if r.get("ref") in op["issues"] and ie._is_blocking_row(r)]]}
print(json.dumps([OPS[op["kind"]](op) for op in json.load(sys.stdin)]))
`;

function runOracle(homeDir: string, ops: readonly Op[]): unknown[] {
  const proc = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    encoding: "utf8",
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      TMPDIR: tempDir(),
      AO_NO_DAEMON: "1",
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      PYTHONIOENCODING: "utf-8",
    },
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as unknown[];
}

function buildEvidenceOps(
  rng: () => number,
  dir: string,
  ledgers: readonly string[],
  n: number,
): Op[] {
  const errs = [null, null, null, null, null, "os", "advice", "value"] as const;
  return Array.from({ length: n }, () => {
    const [req, base, head] = [
      rng() < 0.35,
      pick(rng, [BASES[0], BASES[0].slice(0, 7), null]),
      HEADS[0],
    ];
    const proj =
      rng() < 0.25
        ? {
            target: rng() < 0.5 ? "t" : null,
            unresolved: rng() < 0.5,
            same: rng() < 0.5,
            has_cap: rng() < 0.5,
          }
        : null;
    const capRec = rng() < 0.25 ? "follow cap" : null;
    const w = {
      repo: "example",
      ref: REF,
      base: BASES[0],
      head,
      approval: "https://e.invalid/w",
      verification: ["tests"],
    };
    return {
      kind: "evidence",
      a: {
        ...(base === null ? {} : { base }),
        head,
        ref: REF,
        risk: req ? "high" : "medium",
        ...(rng() < 0.15 ? { plan: true } : {}),
        ...(capRec !== null && rng() < 0.7 ? { _limit_run: pick(rng, ["r1", "missing"]) } : {}),
        ...(rng() < 0.3 ? { available: "p:m1, q:m2" } : {}),
      },
      repo_dir: rng() < 0.3 ? join(dir, "wt-deadbeef") : dir,
      repo: rng() < 0.9 ? "example" : "",
      ref: REF,
      item_ref: rng() < 0.7 ? REF : null,
      names: rng() < 0.4 ? ["example", "other-repo"] : ["example"],
      trusted_names: ["example"],
      aliases: { "alias-old": "example" },
      options: mkOpts(rng),
      required: req,
      signal: rng() < 0.2 ? "status:review/ok" : "none",
      ledger: pick(rng, ledgers),
      default_assets: join(dir, "assets.yaml"),
      clearing: rng() < 0.2,
      full: rng() < 0.3,
      cap_recovery: capRec,
      chain_plan: rng() < 0.2 ? "advisory" : null,
      approvals: rng() < 0.3 ? [w] : null,
      author_runs: rng() < 0.25 ? ["r1", "r4"] : [],
      disqualified_runs: rng() < 0.2 ? ["r4"] : [],
      lr_error: pick(rng, errs),
      bind: rng() < 0.25,
      head,
      proj,
    };
  });
}

function evalEvidence(op: Op, cached: ReadonlyMap<string, readonly Entry[]>): unknown {
  const assets =
    typeof op["chain_plan"] === "string"
      ? yamlOf({ preferences: { review: { chain_plan: op["chain_plan"] } } })
      : yamlOf({});
  const approvalAssets =
    op["approvals"] === null
      ? yamlOf({})
      : yamlOf({ preferences: { review: { authorized_exceptions: op["approvals"] } } });
  const proj = op["proj"] as {
    target: string | null;
    unresolved: boolean;
    same: boolean;
    has_cap: boolean;
  } | null;
  const r = landingReviewEvidence({
    a: op["a"] as Row,
    repoDir: op["repo_dir"] as string,
    defaultAssets: op["default_assets"] as string,
    prepared: null,
    itemRef: op["item_ref"] as string | null,
    localTip: null,
    clearing: op["clearing"] === true,
    full: op["full"] === true,
    capRecovery: op["cap_recovery"] as string | null,
    policy: {
      repo: op["repo"] as string,
      ref: op["ref"] as string,
      names: new Set(op["names"] as string[]),
      trustedNames: new Set(op["trusted_names"] as string[]),
      aliases: new Map(Object.entries(op["aliases"] as Record<string, string>)),
      options: op["options"] as EvOpts,
      required: op["required"] === true,
      signal: op["signal"] as string,
      attestation: null,
      legacyItem: null,
      assets,
      approvalAssets,
    },
    ports: {
      readEntries: () => cached.get(op["ledger"] as string) ?? [],
      authorRuns: () => new Set(op["author_runs"] as string[]),
      disqualifiedRuns: () => op["disqualified_runs"] as string[],
      classifyResolutions: (rows, authors) =>
        rows.map((row, idx) => ({
          ...row,
          _cap_round: idx + 1,
          _implementer_run: typeof row.run_id === "string" && authors.has(row.run_id),
        })),
      loadCatalog: () => new Map([["models", []]]),
      authorReceipts: () => () => null,
      checkedRangeDiffs: () => new Map(),
      landingReview: (cl) => {
        if (op["lr_error"] === "os") throw new LedgerAccessError("disk");
        if (op["lr_error"] === "advice")
          throw new LandingAdviceError("missing full review", ["step-a", "step-b"]);
        if (op["lr_error"] === "value") throw new LandingAdviceError("stale review");
        const reviews = cl.map(
          (row, i) =>
            [
              i + 1,
              op["bind"] === true
                ? { ...row, candidate_sha256: "abc", head: op["head"], dirty: false }
                : row,
            ] as const,
        );
        return { reviews, head: op["head"] as string, inheritedFindings: [], lines: [] };
      },
      verify: {
        qualifies: (row) => row.relation !== "same-family",
        coversGap: () => false,
        checkoutRef: () => op["ref"] as string,
      },
      findings: {
        rebasedResolutionAction: () => "rebased-action",
        recoveryCommands: () => [{ text: "orch.py review-round --ref r" }],
      },
      evidenceProjection: (): EvidenceProjection | null =>
        proj === null
          ? null
          : {
              requestTarget: proj.target,
              unresolvedItems: proj.unresolved,
              sameItems: proj.same,
              hasCapDecision: proj.has_cap,
            },
    },
  });
  const ids = (xs: readonly Row[]) => xs.map((x) => x.run_id ?? null);
  return r.kind === "hold"
    ? [
        "hold",
        r.stop.rc,
        r.stop.recorded,
        r.stop.lastReason,
        r.stop.action,
        r.stop.recovery ?? null,
        [...r.lines],
      ]
    : [
        "evidence",
        r.evidence.head,
        ids(r.evidence.rows),
        ids(r.evidence.ready),
        ids(r.evidence.disclosureRows),
        r.evidence.available,
        [...r.lines],
      ];
}

void test("1,600 op differential parity for _landing_review_evidence + approved #1716 v2 divergence + silent Defer", () => {
  const dir = mkdtempSync(join(tempDir(), "ao-p6b-ev-"));
  try {
    const [ledgerA, ledgerB, ledgerC] = ["a.jsonl", "b.jsonl", "c.jsonl"].map((n) =>
      join(dir, n),
    ) as [string, string, string];
    const ledgers = [
      [
        ledgerA,
        [
          mkRound("r1", "clean", BASES[0], HEADS[0], { repo: "other-repo" }),
          mkRound("r2", "findings", BASES[0], HEADS[0], {
            repo: "other-repo",
            finding_classes: { security: 1 },
          }),
          mkRound("r3", "clean", BASES[0], HEADS[0], { repo: "other-repo", unexecuted: ["tests"] }),
          mkRound("r4", "clean", BASES[0], HEADS[0], { repo: "alias-old" }),
        ],
      ],
      [ledgerB, [mkRound("r4", "clean", BASES[0], HEADS[0], { repo: "example" })]],
      [
        ledgerC,
        Array.from({ length: 13 }, (_, i) =>
          mkRound(`m${i}`, "findings", BASES[0], HEADS[0], { finding_classes: { security: 1 } }),
        ),
      ],
    ] as const;
    for (const [p, rs] of ledgers)
      writeFileSync(p, rs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const readL = (p: string) =>
      Array.from(reviewEntries(p, { events: ["review-round"], strict: true, validate: true }));
    const cached = new Map<string, readonly Entry[]>(ledgers.map(([p]) => [p, readL(p)]));
    const ops = buildEvidenceOps(mulberry32(0x617b7a6c), dir, [ledgerA, ledgerB, ledgerC], 1600);
    assert.equal(ops.length, 1600);

    const issueRow = mkRound("iss-1", "findings", BASES[1], HEADS[0], {
      ref: "issue-7",
      finding_classes: { security: 1 },
    });
    const resolvingPrRow = mkRound("pr-1", "clean", BASES[1], HEADS[1], {
      ref: "pr-42",
      resolves: ["iss-1"],
    });
    const pyResults = runOracle(join(dir, "home"), [
      ...ops,
      {
        kind: "issue_blockers",
        rows: [issueRow, resolvingPrRow],
        issues: ["issue-7"],
        repo: "example",
      },
    ]);
    let deferred = 0;
    for (const [i, op] of ops.entries()) {
      try {
        assert.deepEqual(evalEvidence(op, cached), pyResults[i], `evidence #${i}`);
      } catch (err) {
        if (err instanceof Defer) deferred++;
        else throw err;
      }
    }
    assert.equal(deferred / ops.length < 0.05, true, `deferred ${deferred}/${ops.length} >= 5%`);

    assert.deepEqual(pyResults[ops.length], ["ok", ["iss-1"]]);
    const ledgerLinked = join(dir, "linked.jsonl");
    writeFileSync(
      ledgerLinked,
      [issueRow, resolvingPrRow].map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );
    const collected = collectLinkedRounds(
      readL(ledgerLinked),
      { ref: "pr-42", names: new Set(["example"]), aliases: new Map() },
      ["issue-7"],
      false,
    );
    const tsResolved = evaluateLinkedFindings({
      a: { base: BASES[1], ref: "pr-42" },
      repoDir: dir,
      repo: "example",
      ref: "pr-42",
      head: HEADS[1],
      options: { max_rounds: 3, stop_on_regression: false, after_cap_blocking: ["security"] },
      pr: collected.pr,
      issues: collected.issues,
      independence: { authors: new Set(), verifies: () => false },
    });
    assert.equal(tsResolved.kind, "clear");

    const beforeFiles = readdirSync(dir).sort();
    const protoObj = JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>;
    assert.throws(
      () =>
        evaluateLinkedFindings({
          a: protoObj,
          repoDir: dir,
          repo: "example",
          ref: "pr-42",
          head: HEADS[1],
          options: { max_rounds: 3, stop_on_regression: false, after_cap_blocking: ["security"] },
          pr: [],
          issues: [],
        }),
      Defer,
    );
    assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
