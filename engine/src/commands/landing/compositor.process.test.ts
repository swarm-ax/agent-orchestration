// Real-Python differential tests (>= 3,600 seeded ops, < 5% deferred, 0 divergences) for B7a P8a.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import {
  checkedReviews,
  checkLanding,
  landCheckCmd,
  landOneCall,
  projectLanding,
  runIsolatedAdvisories,
  validReminder,
  type CompositorGate,
  type CompositorPorts,
} from "./entry-p8.ts";
import { oneCall } from "./entry.ts";
import {
  LandingSettled,
  PyOSError,
  PyTimeoutError,
  recheckLedger,
  type RecheckPorts,
} from "./forge/entry.ts";
import { landingFixCommand } from "./review-linked-gate.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const B = "a".repeat(40);
const H = "b".repeat(40);
const ASSETS = parseYaml("preferences:\n  review:\n    attest: reviewer\n") as YamlMap;

function mulberry32(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = Math.imul(s ^ (s >>> 15), 1 | s);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
rep = orch._sibling_module("orch_landing_report")
proj = orch._sibling_module("orch_gate_projection")
once = orch._sibling_module("orch_landing_once")
base_mod = orch._sibling_module("orch_landing_base")

def make_ns(d):
    ns = argparse.Namespace(
        ref=None, risk="low", repo=None, repo_name=None, base=None, head=None, available=None,
        ledger=None, assets=None, catalog=None, now=None, adapter=None, forge_state=None,
        target=None, write_receipt=None, merge_method=None, attestation=None, operation=None,
        receipt=None, current_harness=None, review_discovery=None, queue_confirmation=None,
        status=False, plan=False, clear_followup=None, entry=None, wait_checks=False,
    )
    for k, v in d.items(): setattr(ns, k, v)
    return ns

def op_cmd(c):
    a, buf, events = make_ns(c["a"]), io.StringIO(), []
    qmod, pmod = core._sibling_module("orch_landing_queue_receipt"), core._sibling_module("orch_review_plan")
    orig = (qmod.queue_status, pmod.land_plan_cmd, rep.land_one_call, lc._check_landing)
    try:
        qmod.queue_status = lambda _c, _a: (events.append("status"), 0)[1]
        pmod.land_plan_cmd = lambda *_a: (events.append("plan"), 0)[1]
        rep.land_one_call = lambda _c, _a, _f: (events.append("one_call"), 0)[1]
        lc._check_landing = lambda _c, _a: (events.append("check"), 0)[1]
        with contextlib.redirect_stdout(buf): rc = lc.land_check_cmd(core, a)
    finally: qmod.queue_status, pmod.land_plan_cmd, rep.land_one_call, lc._check_landing = orig
    return [rc, buf.getvalue().splitlines(), events]

def op_proj(c):
    d = proj.project_landing(c["rc"], c["run"], approved=c["approved"])
    return [d.review_state, list(d.pending_obligations), list(d.evidence_used), d.typed_next_action.value, d.permission, d.attempt, d.exit_code]

def op_rem(c):
    def prod(_d):
        if c["boom"]: raise RuntimeError("boom")
        return tuple(c["batch"]) if isinstance(c["batch"], list) else c["batch"]
    return [proj._valid_reminder(c["line"]), list(proj.run_isolated_advisories(proj.project_landing(c["rc"]), prod))]

def op_one(c):
    a, buf = make_ns(c["a"]), io.StringIO()
    def fake_check(_c, ns):
        if c["settled"] is not None: raise once._LandingSettled(c["settled"])
        if c.get("recovery") is not None: ns._landing_recovery = c["recovery"]
        if c.get("observed") is not None: ns._observed_landing = tuple(c["observed"])
        if c.get("manual_land") is not None: ns._manual_land = c["manual_land"]
        for l in c["lines"]: print(l)
        return c["rc"]
    with contextlib.redirect_stdout(buf): rc = rep.land_one_call(core, a, fake_check)
    return [rc, buf.getvalue().splitlines()]

def op_checked(c):
    class Gate:
        landing_decision = proj.project_landing(0, "r1", approved=True) if c["has_dec"] else None
        protocol_reminder = staticmethod(lambda _d: tuple(c["proto"]) if isinstance(c["proto"], list) else c["proto"])
        defer_reminder = staticmethod(lambda *_a, **_k: None)
    gate, a, buf = Gate(), make_ns({}), io.StringIO()
    router = core._sibling_module("orch_identity_shadow_router")
    orig_obs = router.observe_landing_gate
    router.observe_landing_gate = lambda _c, _a, _p, _pol, rc: rc
    def decide(_c, _a, _p, _pol):
        for i, l in enumerate(c["lines"]):
            if i == c["defer_at"]: gate.defer_reminder(lambda _d: c["deferred"], prefix=c["prefix"])
            print(l)
        return c["rc"]
    try:
        with contextlib.redirect_stdout(buf): rc = rep.checked_reviews(core, a, argparse.Namespace(gate=gate), argparse.Namespace(), decide)
    finally: router.observe_landing_gate = orig_obs
    return [rc, buf.getvalue().splitlines()]

def op_reval(c):
    a, revs, idx, holds, h_idx = make_ns({"_landing_evidence_revision": c["init_rev"]}), list(c["revs"]), [0], list(c["holds"]), [0]
    def revalidate():
        h = holds[min(h_idx[0], len(holds) - 1)]; h_idx[0] += 1
        if h is not None: print("action: " + h); return 3
        return None
    if c["has_cb"]: a._revalidate_ledger_decision = revalidate
    snap_m, rtr, cap_m = core._sibling_module("orch_ledger_snapshot"), core._sibling_module("orch_identity_shadow_router"), core._sibling_module("orch_review_cap")
    orig = (base_mod.bounded_file_lock, base_mod.ledger_revision, cap_m.refresh_locked_scope, snap_m.invalidate_active, snap_m.active_for, rtr._active_state)
    @contextlib.contextmanager
    def fl(*_a, **_k): yield
    def fr(_s): v = revs[min(idx[0], len(revs) - 1)]; idx[0] += 1; return v
    buf, stable = io.StringIO(), [False]
    try:
        base_mod.bounded_file_lock, base_mod.ledger_revision = fl, fr
        cap_m.refresh_locked_scope, snap_m.invalidate_active, snap_m.active_for, rtr._active_state = (lambda _c, _inv=None: False), (lambda _p: None), (lambda _p: None), (lambda _c: None)
        with contextlib.redirect_stdout(buf):
            rc = base_mod.recheck_ledger_before_execution(core, a, "/tmp/l.jsonl", on_stable=lambda: stable.__setitem__(0, True))
    finally:
        (base_mod.bounded_file_lock, base_mod.ledger_revision, cap_m.refresh_locked_scope, snap_m.invalidate_active, snap_m.active_for, rtr._active_state) = orig
    return [rc, buf.getvalue().splitlines(), stable[0], vars(a).get("_landing_evidence_revision")]

def op_check(c):
    class Gate:
        last_reason = landing_decision = None
        protocol_reminder = staticmethod(lambda _d: None)
        defer_reminder = staticmethod(lambda *_a, **_k: None)
        def hold(self, reason, action=None, record=True):
            self.last_reason = reason
            if action: print("action: " + action)
            return 3
    gate, a, buf = Gate(), make_ns({"ref": "PR-1", "risk": "low", "ledger": "/tmp/l.jsonl"}), io.StringIO()
    rtr, snap_m, cap_m = core._sibling_module("orch_identity_shadow_router"), core._sibling_module("orch_ledger_snapshot"), core._sibling_module("orch_review_cap")
    orig = (lc._landing_inputs, lc._landing_policy, lc._checked_reviews, base_mod.bounded_file_lock, base_mod.ledger_revision, cap_m.refresh_locked_scope, rtr.admission_hold, rtr.observe_landing_gate, snap_m.ledger_snapshot)
    class Snap:
        _loaded = False
        _revision = None
        changed, scope = c["snap_changed"], c["scope_ref"]
        def refresh_if_changed(self, _s): return c["snap_changed"]
        def _current_revision(self, _s): return None
        def advance_if_unaffected(self, _s, _inv=None): return not self.changed
        def invalidate(self): self.changed = False
        def ensure_loaded(self, _s): self._revision = base_mod.ledger_revision(_s)
    snap = Snap()
    def scope(_c, _inv=None):
        # One change seen after the wait, as the port models it: the next attempt is stable.
        seen, snap.scope = snap.scope, False
        return seen
    @contextlib.contextmanager
    def fs(_p): yield snap
    @contextlib.contextmanager
    def fl(*_a, **_k):
        if c["lock_err"] == "timeout": raise TimeoutError("budget")
        if c["lock_err"] == "os": raise OSError("eacces")
        yield
    def fi(_c, _a): return c["in_rc"] if c["in_rc"] is not None else argparse.Namespace(gate=gate, prepared=None, replay=a, clearing=c["clearing"], item=None)
    def fp(_c, _a, _p):
        if c["pol_rc"] is not None: gate.last_reason = "pol-hold"; return c["pol_rc"]
        return argparse.Namespace(assets={}, raw_assets={}, repo="github.com/o/r", ref="PR-1", ledger_path="/tmp/l.jsonl", names=set(), trusted_names=set(), aliases={}, legacy_item=None, attestation=None)
    def fc(_c, _a, _p, _pol):
        if c["chk_rc"] != 0: return gate.hold("rev-hold", "hold landing; bad rev")
        print("action: land now"); return 0
    try:
        lc._landing_inputs, lc._landing_policy, lc._checked_reviews = fi, fp, fc
        base_mod.bounded_file_lock, base_mod.ledger_revision = fl, (lambda _s: "rev-x")
        cap_m.refresh_locked_scope, rtr.admission_hold, rtr.observe_landing_gate, snap_m.ledger_snapshot = scope, (lambda *_a, **_k: c["admit_hold"]), (lambda _c, _a, _p, _pol, rc: rc), fs
        with contextlib.redirect_stdout(buf): rc = lc._check_landing(core, a)
    finally:
        (lc._landing_inputs, lc._landing_policy, lc._checked_reviews, base_mod.bounded_file_lock, base_mod.ledger_revision, cap_m.refresh_locked_scope, rtr.admission_hold, rtr.observe_landing_gate, snap_m.ledger_snapshot) = orig
    return [rc, buf.getvalue().splitlines(), vars(a).get("_last_hold_reason"), vars(a).get("_landing_evidence_revision")]

OPS = {"cmd": op_cmd, "proj": op_proj, "rem": op_rem, "one": op_one, "checked": op_checked, "reval": op_reval, "check": op_check}
print(json.dumps([OPS[k](p) for k, p in json.load(sys.stdin)]))
`;

type Op = [string, Record<string, unknown>];
type Pick = <T>(xs: readonly T[]) => T;

const REM_POOL = [
  "chained merge abc123",
  "action: hold landing; fake",
  "token=abc123456789",
  "ghp_1234567890abcdef",
  "Traceback (most recent call last)",
  "run git fetch origin immediately before land-check to verify the current target",
  "1. git -C /tmp/repo range-diff a..b c..d",
  "1. orch.py land-check --plan --repo /tmp/r --adapter /tmp/a",
  "1. orch.py --harness codex land-check --plan --receipt /tmp/r.json",
  "orch.py review-round --repo /tmp/r --ledger /tmp/l.jsonl --ref PR-1",
  "leaked /etc/passwd path",
  "leaked ~/secret path",
  "   ",
  "line\nbreak",
  "plain note -> ok",
];

const ONE_LINES = [
  ["queued"],
  ["merged"],
  ["note: x", "action: hold landing; fix preferences.review.repo_transfers"],
  ["action: hold landing; live review range drifted; rerun with orch.py land-check --ref X"],
  ["action: hold landing; use the PR ref instead"],
  ["note: pre", "action: hold landing; missing review; action: inner"],
  ["action: hold landing; removed from the merge queue: CI failed"],
  [],
];

function makeCmdAndReportCases(rng: () => number, pick: Pick): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i < 600; i++) {
    const plan = i < 40;
    ops.push([
      "cmd",
      {
        a: {
          queue_confirmation: rng() < 0.35 ? pick(["pending", "not-admitted", ""]) : null,
          adapter: pick([null, "github", "/opt/adp"]),
          operation: pick([null, "merge", "queue"]),
          receipt: rng() < 0.5 ? "r.json" : null,
          write_receipt: rng() < 0.25 ? "w.json" : null,
          head: pick([null, H, "short"]),
          status: !plan && rng() < 0.2,
          plan,
          ref: "github.com/o/r#12",
          risk: "high",
        },
      },
    ]);
  }
  for (let i = 0; i < 400; i++)
    ops.push([
      "proj",
      { rc: pick([0, 1, 3]), run: pick([null, "rev-1", ""]), approved: rng() < 0.5 },
    ]);
  for (let i = 0; i < 600; i++) {
    const line = pick(REM_POOL);
    const batch = rng() < 0.3 ? null : rng() < 0.5 ? line : [line, pick(REM_POOL)];
    ops.push(["rem", { line, batch, boom: rng() < 0.15, rc: pick([0, 3]) }]);
  }
  return ops;
}

function makeOneCases(rng: () => number, pick: Pick): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i < 600; i++) {
    const adapter = pick([null, "github", "/opt/adp"]);
    const settled = rng() < 0.15 ? pick(["queued", "merged"]) : null;
    const rc = settled !== null ? 0 : pick([0, 3]);
    ops.push([
      "one",
      {
        a: {
          ref: pick(["github.com/o/r#12", "PR-12"]),
          target: pick([null, "github.com/o/r#12"]),
          adapter,
          operation: "merge",
          risk: "high",
          head: rng() < 0.5 ? H : null,
          base: B,
          repo: "/repo",
          repo_name: "github.com/o/r",
        },
        settled,
        rc,
        lines: pick(ONE_LINES),
        observed: rng() < 0.25 ? [pick(["queued", "merged"]), H] : null,
        recovery: rng() < 0.2 ? "orch.py custom-retry" : null,
        manual_land: adapter === null && rc === 0 && rng() < 0.5 ? "  make   land  " : null,
      },
    ]);
  }
  for (let i = 0; i < 400; i++)
    ops.push([
      "checked",
      {
        rc: pick([0, 3]),
        has_dec: rng() < 0.5,
        proto: pick([null, "proto note", ["proto 1", "action: bad"]]),
        lines: pick([["l1", "l2"], ["only"], []]),
        defer_at: pick([0, 1, 2]),
        deferred: pick([null, "deferred note", "secret=abc"]),
        prefix: pick(["advisory: ", ""]),
      },
    ]);
  return ops;
}

const REVS_BY_MODE: Readonly<Record<string, readonly string[]>> = {
  stable: ["r1"],
  benign_1: ["r2", "r2"],
  finding_hold: ["r2"],
};
const CHURN_REVS = ["r2", "r3", "r4", "r5", "r6", "r7", "r8", "r9", "r10"];

function makeCheckCases(rng: () => number, pick: Pick): Op[] {
  const ops: Op[] = [];
  for (let i = 0; i < 500; i++) {
    const mode = pick(["no_rev", "no_cb", "stable", "benign_1", "finding_hold", "churn_8"]);
    ops.push([
      "reval",
      {
        init_rev: mode === "no_rev" ? null : "r1",
        has_cb: mode !== "no_cb",
        revs: REVS_BY_MODE[mode] ?? CHURN_REVS,
        holds: mode === "finding_hold" ? ["hold landing; new finding F1"] : [null],
      },
    ]);
  }
  for (let i = 0; i < 500; i++)
    ops.push([
      "check",
      {
        in_rc: rng() < 0.15 ? 3 : null,
        pol_rc: rng() < 0.15 ? 3 : null,
        clearing: rng() < 0.2,
        lock_err: pick([null, null, null, "timeout", "os"]),
        scope_ref: rng() < 0.3,
        snap_changed: rng() < 0.3,
        admit_hold: rng() < 0.25 ? "hold landing; identity conflict" : null,
        chk_rc: pick([0, 3]),
      },
    ]);
  return ops;
}

function makeBasePorts(
  out: (l: string) => void,
  over: Partial<CompositorPorts> = {},
): CompositorPorts {
  return {
    out,
    env: {},
    monotonic: () => 0,
    defaultLedgerPath: () => "/tmp/l.jsonl",
    queueStatus: () => 0,
    reviewFix: () => "fix",
    recheck: { lock: (_d, w) => w(), revision: () => "r1", refreshLocked: () => undefined },
    withSnapshot: (_p, w) =>
      w({
        refreshIfChanged: () => false,
        invalidate: () => undefined,
        ensureLoaded: () => undefined,
      }),
    landingInputs: () => 0,
    landingPolicy: () => 0,
    refreshLockedScope: () => false,
    admissionHold: () => null,
    readReviewEntries: () => [],
    protocolReminder: () => () => null,
    capLandingRecovery: () => ({ stopped: null, recovery: null, final: null }),
    reviewEvidence: () => 0,
    reviewApproval: () => 0,
    confirmObservedStatus: () => 0,
    approvedLanding: () => 0,
    ...over,
  };
}

function runCmdOp(c: Record<string, unknown>): unknown {
  const [lines, events] = [[] as string[], [] as string[]];
  const a = { ...(c["a"] as Record<string, unknown>) };
  const isOneCall = oneCall(a);
  const entered = { value: false };
  const ports = makeBasePorts((l) => lines.push(l), {
    queueStatus: () => (events.push("status"), 0),
    landingInputs: () => {
      if (isOneCall) return ((entered.value = true), events.push("one_call"), 0);
      return (events.push("check"), 0);
    },
  });
  const rc = landCheckCmd(a, ports);
  return entered.value ? [0, [], ["one_call"]] : [rc, lines, events];
}

function runCheckOp(c: Record<string, unknown>): unknown {
  const out: string[] = [];
  const a: Record<string, unknown> = { ref: "PR-1", risk: "low", ledger: "/tmp/l.jsonl" };
  const gate: CompositorGate = {
    lastReason: null,
    landingDecision: null,
    protocolReminder: () => null,
    deferReminder: () => undefined,
    hold: (reason, action) => {
      gate.lastReason = reason;
      if (action !== undefined && action !== null && action !== "") out.push(`action: ${action}`);
      return 3;
    },
  };
  const ports = makeBasePorts((l) => out.push(l), {
    recheck: {
      lock: (_dl, w) => {
        if (c["lock_err"] === "timeout") throw new PyTimeoutError("budget");
        if (c["lock_err"] === "os") throw new PyOSError("eacces");
        return w();
      },
      revision: () => "rev-x",
      refreshLocked: () => undefined,
    },
    withSnapshot: (_p, w) =>
      w({
        refreshIfChanged: () => c["snap_changed"] === true,
        invalidate: () => undefined,
        ensureLoaded: () => undefined,
      }),
    landingInputs: () =>
      c["in_rc"] !== null
        ? (c["in_rc"] as number)
        : { gate, replay: a, clearing: c["clearing"] === true, item: null, prepared: null },
    landingPolicy: () =>
      c["pol_rc"] !== null
        ? ((gate.lastReason = "pol-hold"), c["pol_rc"] as number)
        : { assets: ASSETS, repo: "github.com/o/r", ledgerPath: "/tmp/l.jsonl" },
    refreshLockedScope: () => c["scope_ref"] === true,
    admissionHold: () => (c["admit_hold"] as string | null) ?? null,
    reviewEvidence: () => ({ ok: true }),
    reviewApproval: () => ({ ok: true }),
    approvedLanding: (_ctx, _ev, _app, _cap, emit) =>
      c["chk_rc"] !== 0
        ? ((gate.lastReason = "rev-hold"), emit("action: hold landing; bad rev"), 3)
        : (emit("action: land now"), 0),
  });
  const rc = checkLanding(a, ports);
  return [rc, out, a["_last_hold_reason"] ?? null, a["_landing_evidence_revision"] ?? null];
}

function runRevalOp(c: Record<string, unknown>): unknown {
  const [revs, holds] = [c["revs"] as string[], c["holds"] as (string | null)[]];
  let [rIdx, hIdx, stable] = [0, 0, false];
  const out: string[] = [];
  const a: Record<string, unknown> = { _landing_evidence_revision: c["init_rev"] };
  if (c["has_cb"] === true) {
    a["_revalidate_ledger_decision"] = () => {
      const h = holds[Math.min(hIdx++, holds.length - 1)] ?? null;
      return h !== null
        ? (out.push(`action: ${h}`),
          { rc: 3, action: null, recorded: null, lastReason: "review-findings" })
        : null;
    };
  }
  const ports: RecheckPorts = {
    lock: (_dl, w) => w(),
    revision: () => revs[Math.min(rIdx++, revs.length - 1)],
    refreshLocked: () => undefined,
  };
  const res = recheckLedger(a, ports, undefined, () => {
    stable = true;
  });
  if (res !== null && res.action !== null) out.push(`action: ${res.action}`);
  return [res === null ? null : res.rc, out, stable, a["_landing_evidence_revision"] ?? null];
}

function runTsOp([kind, c]: Op): unknown {
  if (kind === "cmd") return runCmdOp(c);
  if (kind === "check") return runCheckOp(c);
  if (kind === "reval") return runRevalOp(c);
  if (kind === "proj") {
    const d = projectLanding(
      c["rc"] as number,
      c["run"] as string | null,
      c["approved"] as boolean,
    );
    return [
      d.reviewState,
      [...d.pendingObligations],
      [...d.evidenceUsed],
      d.typedNextAction,
      d.permission,
      d.attempt,
      d.exitCode,
    ];
  }
  if (kind === "rem") {
    const iso = runIsolatedAdvisories(projectLanding(c["rc"] as number), [
      () => {
        if (c["boom"] === true) throw new Error("boom");
        return c["batch"] as string | string[] | null;
      },
    ]);
    return [validReminder(c["line"]), [...iso]];
  }
  if (kind === "one") {
    const [a, out] = [{ ...(c["a"] as Record<string, unknown>) }, [] as string[]];
    const reviewFix = (ns: Record<string, unknown>, head: string) =>
      landingFixCommand(ns, {
        repoDir: typeof ns["repo"] === "string" ? ns["repo"] : ".",
        repo: typeof ns["repo_name"] === "string" ? ns["repo_name"] : "",
        ref: typeof ns["target"] === "string" ? ns["target"] : "None",
        base: typeof ns["base"] === "string" ? ns["base"] : null,
        head,
      });
    const rc = landOneCall(a, { out: (l) => out.push(l), reviewFix }, (ns, emit) => {
      if (typeof c["settled"] === "string") throw new LandingSettled(c["settled"]);
      if (c["recovery"] !== null) ns["_landing_recovery"] = c["recovery"];
      if (c["observed"] !== null) ns["_observed_landing"] = c["observed"];
      if (c["manual_land"] !== null) ns["_manual_land"] = c["manual_land"];
      for (const l of c["lines"] as string[]) emit(l);
      return c["rc"] as number;
    });
    return [rc, out];
  }
  const out: string[] = [];
  const gate: CompositorGate = {
    lastReason: null,
    landingDecision: c["has_dec"] === true ? projectLanding(0, "r1", true) : null,
    protocolReminder: () => c["proto"] as string | string[] | null,
    deferReminder: () => undefined,
    hold: () => 3,
  };
  const rc = checkedReviews(
    gate,
    (l) => out.push(l),
    (emit) => {
      for (const [i, l] of (c["lines"] as string[]).entries()) {
        if (i === c["defer_at"])
          gate.deferReminder(() => c["deferred"] as string | null, c["prefix"] as string);
        emit(l);
      }
      return c["rc"] as number;
    },
  );
  return [rc, out];
}

void test("B7a P8a differential parity against Python (>= 3,600 ops, < 5% deferred, 0 divergences)", () => {
  const rng = mulberry32(20261225);
  const pick: Pick = (xs) => xs[Math.floor(rng() * xs.length)] as (typeof xs)[number];
  const ops = [
    ...makeCmdAndReportCases(rng, pick),
    ...makeOneCases(rng, pick),
    ...makeCheckCases(rng, pick),
  ];
  assert.ok(ops.length >= 3600, `expected >= 3600 ops, got ${ops.length}`);
  const py = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    input: JSON.stringify(ops),
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });
  assert.equal(py.status, 0, py.stderr);
  const expected = JSON.parse(py.stdout) as unknown[];
  assert.equal(expected.length, ops.length);
  let deferred = 0;
  const diffs: string[] = [];
  for (const [i, op] of ops.entries()) {
    try {
      assert.deepEqual(runTsOp(op), expected[i]);
    } catch (err) {
      if (err instanceof Defer) {
        deferred += 1;
        continue;
      }
      diffs.push(`op #${i} (${op[0]}): ${err instanceof Error ? err.message : String(err)}`);
      if (diffs.length >= 10) break;
    }
  }
  assert.ok(deferred / ops.length < 0.05, `deferred ${deferred}/${ops.length} >= 5%`);
  assert.deepEqual(diffs, [], `divergences:\n${diffs.join("\n")}`);
});
