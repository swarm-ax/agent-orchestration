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
  checkLandingVerification,
  collectLinkedRounds,
  evaluateLinkedFindings,
  LandingAdviceError,
  landingReviewEvidence,
  landingReviewFixCommand,
  reviewDiscovery,
  reviewExceptionMatches,
  reviewResolutionRows,
  suspiciousRepo,
  verificationHoldAction,
  type EvidenceProjection,
} from "./entry-p6b.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const BASES = ["0".repeat(40), "1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
const HEADS = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)] as const;
const REFS = ["github.com/org/example#42", "PR-42"] as const;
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

const pick = <T>(rng: () => number, items: readonly T[]): T => items[Math.floor(rng() * items.length)] as T;
const makeOptions = (rng: () => number) => ({
  max_rounds: 1 + Math.floor(rng() * 4),
  stop_on_regression: rng() < 0.5,
  after_cap_blocking: (rng() < 0.5 ? ["security"] : ["security", "bug"]) as readonly string[],
  block_followups_before_cap: rng() < 0.5,
  round_counting: rng() < 0.5 ? "patch" : "review",
  allow_authorized_exception: rng() < 0.5,
});
const mkRound = (runId: string, result: string, base: string, head: string, extra: Row = {}): Row => ({
  event: "review-round", run_id: runId, repo: "example", ref: REFS[0], base, head, dirty: false,
  result, evidence: ["ok"], role: "reviewer", relation: "cross-family", ...extra,
});
const yamlOf = (obj: unknown): YamlMap => parseYaml(JSON.stringify(obj)) as YamlMap;

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc, rv, rr = orch._sibling_module("orch_landing_check"), orch._sibling_module("orch_review_verification"), core._review_rounds
ie, rp, re_ev = orch._sibling_module("orch_gate_identity_issue_edges"), orch._sibling_module("orch_review_policy"), orch._sibling_module("orch_review_range_evidence")
sr, pl = orch._sibling_module("orch_identity_shadow_router"), orch._sibling_module("orch_review_plan")

class Gate:
    def __init__(self, assets=None): self.inputs, self.last_reason, self.calls, self.assets = None, None, [], assets or {}
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason; self.calls.append([reason, action, record])
        if action is not None: core._action(action)
        return 3

def run_check_verif(op):
    gate, out, a = Gate(), io.StringIO(), argparse.Namespace(**op["a"])
    gate.inputs = {}
    pf = types.SimpleNamespace(gate=gate, repo_dir=op["repo_dir"], item=(types.SimpleNamespace(ref=op["item_ref"]) if op["item_ref"] else None), clearing=op["clearing"])
    pol = types.SimpleNamespace(repo=op["repo"], ref=op["ref"], aliases=op["aliases"], options=op["options"],
        approval_assets=({"preferences": {"review": {"authorized_exceptions": op["approvals"]}}} if op["approvals"] is not None else {}),
        legacy_item=({"ref": op["legacy_ref"]} if op["legacy_ref"] else None))
    covers = set(tuple(p) for p in op["covers"])
    saved = (rv._covers_gap, core._review_checkout_ref, core.def_assets, core._review_deltas._contained_fix_qualifier)
    rv._covers_gap = lambda c, rd, ex, gap: isinstance(ex[0], str) and isinstance(ex[1], str) and bool(core.COMMIT_SHA.fullmatch(ex[0])) and bool(core.COMMIT_SHA.fullmatch(ex[1])) and (ex[0], ex[1], gap.get("base"), gap.get("head")) in covers
    core._review_checkout_ref, core.def_assets = (lambda rd, r: op["checkout_ref"]), (lambda: op["default_assets"])
    core._review_deltas._contained_fix_qualifier = lambda *args, **kw: (lambda row, prefix: row.get("relation") != "same-family" and op["qualify"])
    try:
        with contextlib.redirect_stdout(out):
            rc = rv.check_landing(core, a, pf, pol, op["rows"], [(n, r) for n, r in op["accepted"]], lambda: {"models": []},
                lambda b, h: ({"model": "impl-a", "role": "implementer"} if op["has_author"] else None),
                set(), op["head"], lc._review_exception_matches, {})
        lines = out.getvalue().splitlines()
        waived = gate.inputs.get("waived_verification")
        if rc is None: return ["waived", waived, lines] if waived else ["clear", None, lines]
        return ["hold", rc, gate.calls[-1][0], gate.calls[-1][1], lines[:-1]]
    except ValueError as exc: return ["error", str(exc)]
    finally: rv._covers_gap, core._review_checkout_ref, core.def_assets, core._review_deltas._contained_fix_qualifier = saved

def run_verif_hold(op):
    gate, out, orig = Gate(), io.StringIO(), core.def_assets
    core.def_assets = lambda: op["default_assets"]
    try:
        with contextlib.redirect_stdout(out):
            rv.hold(core, argparse.Namespace(**op["a"]), gate, op["repo_dir"], op["repo"], op["ref"], op["base"], op["head"], op["pending"], op["options"])
        return ["ok", gate.calls[-1][1]]
    finally: core.def_assets = orig

def run_helpers(op):
    s = op["sub"]
    if s == "exc_match": return ["ok", bool(lc._review_exception_matches(core, op["row"], op["repo"], set(op["refs"]), op["aliases"], op["base"], op["head"]))]
    if s == "discovery": return ["ok", core._review_discovery(argparse.Namespace(**op["a"]))]
    if s == "suspicious": return ["ok", bool(core._suspicious_repo(op["repo"]))]
    return ["ok", re_ev._review_fix_command(core, argparse.Namespace(**op["a"]), op["repo_dir"], op["repo"], op["ref"], op["base"], op["head"], delta=op["delta"], rebase=op["rebase"], resolves=op["resolves"], amend=op["amend"])]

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
        with contextlib.redirect_stdout(out):
            res = lc._landing_review_evidence(core, a, pf, pol, op["cap_recovery"])
        lines = out.getvalue().splitlines()
        if isinstance(res, int):
            act = next((l[8:] for l in reversed(lines) if l.startswith("action: ")), None)
            return ["hold", res, (gate.calls[-1][0] if gate.calls else None), gate.last_reason, act, getattr(a, "_landing_recovery", None), [l for l in lines if not l.startswith("action: ")]]
        return ["evidence", res.head, [r.get("run_id") for r in res.rows], [r.get("run_id") for r in res.ready], [r.get("run_id") for r in res.disclosure_rows], res.available, lines]
    finally:
        cg["_FULL"], core.def_assets, core._review_author_runs, rp.disqualified_runs, core._landing_review, core._checked_range_diffs, sr.ensure_bundle, sr.observe_rows, core._review_deltas._contained_fix_qualifier, pl.review_advisory, im.rebased_resolution_action, cm.recovery_commands, core._review_checkout_ref = saved

OPS = {
    "check_verif": run_check_verif, "verif_hold": run_verif_hold, "helper": run_helpers, "evidence": run_evidence,
    "res_rows": lambda op: ["ok", [[r.get("run_id"), r.get("_cap_round"), r.get("_implementer_run"), r.get("resolves")] for r in rr._review_resolution_rows(core, [dict(r) for r in op["rows"]], op["options"], set(op["impl_runs"]), "/tmp/repo")]],
    "issue_blockers": lambda op: ["ok", [b.get("run_id") for b in ie._issue_collect_blockers(core, [dict(r) for r in op["rows"]], set(op["issues"]), op["repo"], {})]],
}
print(json.dumps([OPS[op["kind"]](op) for op in json.load(sys.stdin)]))
`;

function runOracle(homeDir: string, ops: readonly Record<string, unknown>[]): unknown[] {
  const proc = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT, encoding: "utf8", input: JSON.stringify(ops), maxBuffer: 128 * 1024 * 1024,
    env: { PATH: process.env.PATH ?? "", HOME: homeDir, TMPDIR: process.env.TMPDIR ?? "/dev/shm", AO_NO_DAEMON: "1", AO_REQUIRE_ENGINE_SANDBOX: "1", PYTHONIOENCODING: "utf-8" },
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as unknown[];
}

function buildCheckVerifOps(rng: () => number, dir: string, count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, (_, i) => {
    const [bGap, hGap, bLand, hLand] = [pick(rng, BASES), pick(rng, HEADS), pick(rng, BASES), pick(rng, HEADS)];
    const landBase = [bLand, bLand.toUpperCase(), bLand.slice(0, 7), "", null][i % 5];
    const rows: Row[] = [mkRound(`g${i}`, "findings", bGap, hGap, { finding_classes: { "follow-up": 1 }, unexecuted: rng() < 0.5 ? ["matrix"] : ["matrix", "smoke"], ...(rng() < 0.5 ? { implementer: "impl-a" } : {}) })];
    const covers: (string | null)[][] = [];
    if (rng() < 0.7) {
      const [b, h] = [rng() < 0.5 ? bLand : pick(rng, BASES), rng() < 0.5 ? hLand : pick(rng, HEADS)];
      rows.push(mkRound(`c${i}`, rng() < 0.75 ? "clean" : "findings", b, h, { relation: rng() < 0.25 ? "same-family" : "cross-family", ...(rng() < 0.2 ? { delta_from: pick(rng, HEADS) } : {}) }));
      if (rng() < 0.35) covers.push([b, h, bGap, hGap]);
    }
    const w = { repo: "example", ref: REFS[0], base: bLand, head: hLand, approval: "https://example.invalid/w/1", verification: rng() < 0.7 ? ["matrix", "smoke"] : ["matrix"] };
    return { kind: "check_verif", a: { ...(landBase === null ? {} : { base: landBase }), head: hLand, ref: REFS[0] }, repo_dir: dir, repo: "example", ref: REFS[0], item_ref: rng() < 0.7 ? REFS[0] : null, checkout_ref: REFS[0], legacy_ref: rng() < 0.2 ? "PR-42" : null, aliases: rng() < 0.3 ? { old: "example" } : {}, options: makeOptions(rng), approvals: rng() < 0.4 ? [w] : rng() < 0.5 ? [] : null, default_assets: join(dir, "assets.yaml"), clearing: rng() < 0.3, rows, accepted: [], head: hLand, covers, qualify: rng() < 0.7, has_author: rng() < 0.6 };
  });
}

function buildMiscOps(rng: () => number, dir: string): Record<string, unknown>[] {
  const ops: Record<string, unknown>[] = [];
  for (let i = 0; i < 500; i++) {
    const pending = [mkRound("p1", "findings", BASES[0], HEADS[0], { unexecuted: ["a", "b"] }), mkRound("p2", "findings", BASES[1], HEADS[1], { unexecuted: ["b", "c"], ...(rng() < 0.5 ? { implementer: "m1" } : {}) })].slice(0, 1 + Math.floor(rng() * 2));
    ops.push({ kind: "verif_hold", a: { ref: REFS[0], ...(rng() < 0.4 ? { assets: join(dir, "a.yaml") } : {}), ...(rng() < 0.3 ? { current_harness: "codex" } : {}) }, repo_dir: dir, repo: "example", ref: REFS[0], base: pick(rng, [BASES[0], "", null]), head: pick(rng, [HEADS[0], "", null]), pending, options: makeOptions(rng), default_assets: join(dir, "def.yaml") });
  }
  for (let i = 0; i < 500; i++)
    ops.push({ kind: "res_rows", rows: [mkRound("r1", pick(rng, RESULTS), BASES[0], HEADS[0], { finding_classes: pick(rng, [{ security: 1 }, { "follow-up": 1 }]) }), mkRound("r2", pick(rng, RESULTS), BASES[0], HEADS[1], { resolves: rng() < 0.6 ? ["r1"] : ["r1", "missing"], finding_classes: pick(rng, [{ "follow-up": 1 }, { security: 1 }]) })], options: makeOptions(rng), impl_runs: rng() < 0.3 ? ["r2"] : [] });
  for (let i = 0; i < 500; i++) {
    const sub = ["exc_match", "discovery", "suspicious", "fix_cmd"][i % 4]!;
    if (sub === "exc_match") ops.push({ kind: "helper", sub, row: { repo: pick(rng, ["example", "alias-a", "other"]), ref: pick(rng, REFS), base: pick(rng, BASES), head: pick(rng, HEADS) }, repo: "example", refs: rng() < 0.5 ? [REFS[0]] : [REFS[0], REFS[1]], aliases: { "alias-a": "example" }, base: BASES[0], head: HEADS[0] });
    else if (sub === "discovery") ops.push({ kind: "helper", sub, a: { ...(rng() < 0.5 ? { review_discovery: pick(rng, ["p:a, q:b", "", " , "]) } : {}), ...(rng() < 0.5 ? { available: pick(rng, ["x:y", ""]) } : {}) } });
    else if (sub === "suspicious") ops.push({ kind: "helper", sub, repo: pick(rng, ["example", "", "unknown", ".dot", "t3-abcdef", "wt-1", "x-deadbeef", "a/b"]) });
    else {
      const amend = rng() < 0.3 ? "run-9" : null;
      ops.push({ kind: "helper", sub, a: { ref: REFS[0], ...(rng() < 0.4 ? { assets: join(dir, "a.yaml") } : {}) }, repo_dir: dir, repo: rng() < 0.8 ? "example" : "", ref: REFS[0], base: amend ? null : pick(rng, [BASES[0], null]), head: amend ? null : pick(rng, [HEADS[0], null]), delta: amend ? null : pick(rng, [HEADS[1], null]), rebase: amend ? null : rng() < 0.3 ? [BASES[1], HEADS[1]] : null, resolves: rng() < 0.5 ? ["r1", "r2"] : [], amend });
    }
  }
  return ops;
}

function buildEvidenceOps(rng: () => number, dir: string, ledgers: readonly string[], count: number): Record<string, unknown>[] {
  return Array.from({ length: count }, () => {
    const [required, base, head] = [rng() < 0.35, pick(rng, [BASES[0], BASES[0].slice(0, 7), null]), HEADS[0]];
    const proj = rng() < 0.25 ? { target: rng() < 0.5 ? "t" : null, unresolved: rng() < 0.5, same: rng() < 0.5, has_cap: rng() < 0.5 } : null;
    return {
      kind: "evidence",
      a: { ...(base === null ? {} : { base }), head, ref: REFS[0], risk: required ? "high" : "medium", ...(rng() < 0.15 ? { plan: true } : {}), ...(rng() < 0.2 ? { _limit_run: pick(rng, ["r1", "missing"]) } : {}), ...(rng() < 0.3 ? { available: "p:m1, q:m2" } : {}) },
      repo_dir: rng() < 0.3 ? join(dir, "wt-deadbeef") : dir, repo: rng() < 0.9 ? "example" : "", ref: REFS[0], item_ref: rng() < 0.7 ? REFS[0] : null,
      names: rng() < 0.4 ? ["example", "other-repo"] : ["example"], trusted_names: ["example"], aliases: { "alias-old": "example" },
      options: makeOptions(rng), required, signal: rng() < 0.2 ? "status:review/ok" : "none", ledger: pick(rng, ledgers), default_assets: join(dir, "assets.yaml"),
      clearing: rng() < 0.2, full: rng() < 0.3, cap_recovery: rng() < 0.2 ? "follow cap" : null, chain_plan: rng() < 0.2 ? "advisory" : null,
      approvals: rng() < 0.3 ? [{ repo: "example", ref: REFS[0], base: BASES[0], head, approval: "https://e.invalid/w", verification: ["tests"] }] : null,
      author_runs: rng() < 0.25 ? ["r1", "r4"] : [], disqualified_runs: rng() < 0.2 ? ["r4"] : [],
      lr_error: pick(rng, [null, null, null, null, null, "os", "advice", "value"]), bind: rng() < 0.25, head, proj,
    };
  });
}

function evalCheckVerif(op: Record<string, unknown>): unknown {
  const covers = new Set((op["covers"] as (string | null)[][]).map((p) => JSON.stringify(p)));
  const approvalAssets = op["approvals"] === null ? yamlOf({}) : yamlOf({ preferences: { review: { authorized_exceptions: op["approvals"] } } });
  try {
    const r = checkLandingVerification({
      a: op["a"] as Row, repoDir: op["repo_dir"] as string, repo: op["repo"] as string, ref: op["ref"] as string,
      itemRef: op["item_ref"] as string | null, checkoutRef: () => op["checkout_ref"] as string, legacyItemRef: op["legacy_ref"] as string | null,
      aliases: new Map(Object.entries(op["aliases"] as Record<string, string>)), options: op["options"] as Parameters<typeof checkLandingVerification>[0]["options"],
      approvalAssets, defaultAssets: op["default_assets"] as string, clearing: op["clearing"] === true, rows: op["rows"] as Row[],
      accepted: op["accepted"] as readonly (readonly [number, Row])[], head: op["head"] as string, rebaseErrors: new Map(),
      qualifies: (row) => row.relation !== "same-family" && op["qualify"] === true,
      authorFor: () => (op["has_author"] === true ? { model: "impl-a", role: "implementer" } : null),
      coversGap: (ex, gap) => covers.has(JSON.stringify([ex[0], ex[1], gap.base ?? null, gap.head ?? null])),
    });
    return r.kind === "clear" ? ["clear", null, []] : r.kind === "waived" ? ["waived", r.waivedVerification, [...r.lines]] : ["hold", r.stop.rc, r.stop.recorded, r.stop.action, [...r.lines]];
  } catch (err) {
    if (err instanceof Defer) throw err;
    return ["error", (err as Error).message];
  }
}

function evalEvidence(op: Record<string, unknown>, cached: ReadonlyMap<string, readonly Entry[]>): unknown {
  const assets = op["chain_plan"] ? yamlOf({ preferences: { review: { chain_plan: op["chain_plan"] } } }) : yamlOf({});
  const approvalAssets = op["approvals"] === null ? yamlOf({}) : yamlOf({ preferences: { review: { authorized_exceptions: op["approvals"] } } });
  const proj = op["proj"] as { target: string | null; unresolved: boolean; same: boolean; has_cap: boolean } | null;
  const r = landingReviewEvidence({
    a: op["a"] as Row, repoDir: op["repo_dir"] as string, defaultAssets: op["default_assets"] as string, prepared: null, itemRef: op["item_ref"] as string | null,
    localTip: null, localRemote: null, targetTip: null, clearing: op["clearing"] === true, full: op["full"] === true, capRecovery: op["cap_recovery"] as string | null,
    policy: { repo: op["repo"] as string, ref: op["ref"] as string, fixedRepo: false, names: new Set(op["names"] as string[]), trustedNames: new Set(op["trusted_names"] as string[]), aliases: new Map(Object.entries(op["aliases"] as Record<string, string>)), options: op["options"] as Parameters<typeof landingReviewEvidence>[0]["policy"]["options"], required: op["required"] === true, signal: op["signal"] as string, attestation: null, legacyItem: null, assets, approvalAssets },
    ports: {
      readEntries: () => cached.get(op["ledger"] as string) ?? [], authorRuns: () => new Set(op["author_runs"] as string[]), disqualifiedRuns: () => op["disqualified_runs"] as string[],
      loadCatalog: () => new Map([["models", []]]), authorReceipts: () => () => null, allowSameFamily: () => false, rebaseAuthor: () => null, checkedRangeDiffs: () => new Map(),
      landingReview: ({ classified }) => {
        const err = op["lr_error"] as string | null;
        if (err === "os") throw new LedgerAccessError("disk");
        if (err === "advice") throw new LandingAdviceError("missing full review", ["step-a", "step-b"]);
        if (err === "value") throw new LandingAdviceError("stale review");
        return { reviews: classified.map((row, i) => [i + 1, op["bind"] === true ? { ...row, candidate_sha256: "abc", head: op["head"], dirty: false } : row] as const), head: op["head"] as string, inheritedFindings: [], lines: [] };
      },
      qualifiesVerification: (row) => row.relation !== "same-family", coversGap: () => false, checkoutRef: () => op["ref"] as string,
      rebasedResolutionAction: () => "rebased-action", recoveryCommands: () => [{ text: "orch.py review-round --ref r" }],
      evidenceProjection: (): EvidenceProjection | null => (proj === null ? null : { requestTarget: proj.target, unresolvedItems: proj.unresolved, sameItems: proj.same, hasCapDecision: proj.has_cap }),
    },
  });
  return r.kind === "hold"
    ? ["hold", r.stop.rc, r.stop.recorded, r.stop.lastReason, r.stop.action, r.stop.recovery ?? null, [...r.lines]]
    : ["evidence", r.evidence.head, r.evidence.rows.map((x) => x.run_id ?? null), r.evidence.ready.map((x) => x.run_id ?? null), r.evidence.disclosureRows.map((x) => x.run_id ?? null), r.evidence.available, [...r.lines]];
}

function evalOp(op: Record<string, unknown>, cached: ReadonlyMap<string, readonly Entry[]>): unknown {
  const kind = op["kind"] as string;
  if (kind === "check_verif") return evalCheckVerif(op);
  if (kind === "evidence") return evalEvidence(op, cached);
  if (kind === "verif_hold")
    return ["ok", verificationHoldAction({ a: op["a"] as Row, repoDir: op["repo_dir"] as string, repo: op["repo"] as string, ref: op["ref"] as string, base: op["base"] as string | null, head: op["head"] as string | null, pending: op["pending"] as Row[], options: op["options"] as Parameters<typeof verificationHoldAction>[0]["options"], defaultAssets: op["default_assets"] as string })];
  if (kind === "res_rows")
    return ["ok", reviewResolutionRows(op["rows"] as Row[], op["options"] as Parameters<typeof reviewResolutionRows>[1], new Set(op["impl_runs"] as string[])).map((r) => [r.run_id ?? null, r._cap_round ?? null, r._implementer_run ?? null, r.resolves ?? null])];
  const sub = op["sub"] as string;
  if (sub === "exc_match") return ["ok", reviewExceptionMatches(op["row"], op["repo"] as string, new Set(op["refs"] as string[]), new Map(Object.entries(op["aliases"] as Record<string, string>)), op["base"] as string, op["head"] as string)];
  if (sub === "discovery") return ["ok", reviewDiscovery(op["a"] as Row)];
  if (sub === "suspicious") return ["ok", suspiciousRepo(op["repo"])];
  return ["ok", landingReviewFixCommand(op["a"] as Row, { repoDir: op["repo_dir"] as string, repo: op["repo"] as string, ref: op["ref"] as string, base: op["base"] as string | null, head: op["head"] as string | null, delta: op["delta"] as string | null, rebase: op["rebase"] as readonly [string, string] | null, resolves: op["resolves"] as readonly string[], amend: op["amend"] as string | null })];
}

void test("3,600 op differential parity against real Python + approved #1716 v2 divergence + silent Defer", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/dev/shm", "ao-p6b-3600-"));
  try {
    const [ledgerA, ledgerB, ledgerC] = [join(dir, "a.jsonl"), join(dir, "b.jsonl"), join(dir, "c.jsonl")];
    const rowsA = [mkRound("r1", "clean", BASES[0], HEADS[0], { repo: "other-repo" }), mkRound("r2", "findings", BASES[0], HEADS[0], { repo: "other-repo", finding_classes: { security: 1 } }), mkRound("r3", "clean", BASES[0], HEADS[0], { repo: "other-repo", unexecuted: ["tests"] }), mkRound("r4", "clean", BASES[0], HEADS[0], { repo: "alias-old" })];
    const rowsB = [mkRound("r4", "clean", BASES[0], HEADS[0], { repo: "example" })];
    const rowsC = Array.from({ length: 13 }, (_, i) => mkRound(`m${i}`, "findings", BASES[0], HEADS[0], { finding_classes: { security: 1 } }));
    for (const [p, rs] of [[ledgerA, rowsA], [ledgerB, rowsB], [ledgerC, rowsC]] as const)
      writeFileSync(p, rs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const cached = new Map<string, readonly Entry[]>([ledgerA, ledgerB, ledgerC].map((p) => [p, Array.from(reviewEntries(p, { events: ["review-round"], strict: true, validate: true }))]));
    const rng = mulberry32(0x617b7a6b);
    const ops = [...buildCheckVerifOps(rng, dir, 900), ...buildMiscOps(rng, dir), ...buildEvidenceOps(rng, dir, [ledgerA, ledgerB, ledgerC], 1200)];
    assert.equal(ops.length, 3600);

    const issueRow = mkRound("iss-1", "findings", BASES[1], HEADS[0], { ref: "issue-7", finding_classes: { security: 1 } });
    const resolvingPrRow = mkRound("pr-1", "clean", BASES[1], HEADS[1], { ref: "pr-42", resolves: ["iss-1"] });
    const pyResults = runOracle(join(dir, "home"), [...ops, { kind: "issue_blockers", rows: [issueRow, resolvingPrRow], issues: ["issue-7"], repo: "example" }]);
    let deferred = 0;
    for (const [i, op] of ops.entries()) {
      try { assert.deepEqual(evalOp(op, cached), pyResults[i], `${String(op["kind"])} #${i}`); }
      catch (err) { if (err instanceof Defer) deferred++; else throw err; }
    }
    assert.equal(deferred / ops.length < 0.05, true, `deferred ${deferred}/${ops.length} >= 5%`);

    assert.deepEqual(pyResults[ops.length], ["ok", ["iss-1"]]);
    const ledgerLinked = join(dir, "linked.jsonl");
    writeFileSync(ledgerLinked, [issueRow, resolvingPrRow].map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    const collected = collectLinkedRounds({ entries: Array.from(reviewEntries(ledgerLinked, { events: ["review-round"], strict: true, validate: true })), prRef: "pr-42", issueRefs: ["issue-7"], names: new Set(["example"]), aliases: new Map(), legacy: false });
    const tsResolved = evaluateLinkedFindings({ a: { base: BASES[1], ref: "pr-42" }, repoDir: dir, repo: "example", ref: "pr-42", head: HEADS[1], options: { max_rounds: 3, stop_on_regression: false, after_cap_blocking: ["security"] }, pr: collected.pr, issues: collected.issues, independence: { authors: new Set(), verifies: () => false } });
    assert.equal(tsResolved.kind, "clear");

    const beforeFiles = readdirSync(dir).sort();
    const protoObj = JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>;
    assert.throws(() => reviewExceptionMatches(protoObj, "example", new Set([REFS[0]]), new Map(), BASES[0], HEADS[0]), Defer);
    assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
