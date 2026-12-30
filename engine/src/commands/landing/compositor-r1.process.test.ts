// R1 regression & real-Python differential tests for PR #1980 findings F1, F2, and F4 (Part of #617).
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
  validReminder,
  type CompositorGate,
  type CompositorPorts,
} from "./entry-p8.ts";
import { recheckLedger, type RecheckPorts } from "./forge/entry.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const ASSETS = parseYaml("preferences:\n  landing:\n    github_check_evidence: true\n") as YamlMap;

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
proj = orch._sibling_module("orch_gate_projection")
base_mod = orch._sibling_module("orch_landing_base")
rtr = core._sibling_module("orch_identity_shadow_router")
snap_m = core._sibling_module("orch_ledger_snapshot")
cap_m = core._sibling_module("orch_review_cap")

def make_ns(d):
    ns = argparse.Namespace(
        ref=None, risk="high", repo="/repo", repo_name="github.com/o/r", base=None, head=None,
        available=None, ledger="/tmp/l.jsonl", assets=None, catalog=None, now=None, adapter="/opt/adp",
        forge_state=None, target="github.com/o/r#12", write_receipt=None, merge_method=None,
        attestation=None, operation="merge", receipt=None, current_harness=None, review_discovery=None,
        queue_confirmation=None, status=False, plan=False, clear_followup=None, entry=None, wait_checks=False,
    )
    for k, v in d.items():
        setattr(ns, k, v)
    return ns

def op_f1(c):
    class Gate:
        last_reason = landing_decision = None
        protocol_reminder = staticmethod(lambda _d: None)
        defer_reminder = staticmethod(lambda *_a, **_k: None)
        def hold(self, reason, action=None, record=True):
            self.last_reason = reason
            if action:
                print("action: " + action)
            return 3
    gate = Gate()
    a = make_ns(c["a"])
    state = {"rev": "r1", "changed": False}
    orig = (
        lc._landing_inputs, lc._landing_policy, lc._review_evidence_with_cap,
        lc._landing_review_approval, lc._approved_landing,
        base_mod.bounded_file_lock, base_mod.ledger_revision,
        cap_m.refresh_locked_scope, rtr.admission_hold, rtr.observe_landing_gate, rtr._active_state,
        snap_m.ledger_snapshot, snap_m.invalidate_active, snap_m.active_for,
    )
    class Snap:
        _loaded = False
        _revision = None
        def refresh_if_changed(self, _s): return False
        def _current_revision(self, _s): return base_mod.ledger_revision(_s)
        def advance_if_unaffected(self, _s, _inv=None): return True
        def invalidate(self): pass
        def ensure_loaded(self, _s): self._revision = base_mod.ledger_revision(_s)
    @contextlib.contextmanager
    def noop_ctx(*_a, **_k): yield Snap()
    def fake_inputs(_c, ns):
        return argparse.Namespace(gate=gate, prepared=None, replay=ns, clearing=False, item=None)
    def fake_policy(_c, _ns, _pre):
        return argparse.Namespace(assets={}, raw_assets={}, repo="github.com/o/r", ref="github.com/o/r#12", ledger_path="/tmp/l.jsonl", names=set(), trusted_names=set(), aliases={}, legacy_item=None, attestation=None)
    def fake_ev(_c, _ns, pre, _pol):
        if state["changed"] and c["kind"] == "finding":
            print("finding: F99 blocking")
            return pre.gate.hold("review-findings", "hold landing; blocking finding F99"), None, None
        return argparse.Namespace(head="a" * 40), None, None
    def fake_app(_c, _ns, _pre, _pol, _ev, _cap):
        return argparse.Namespace(ok=True)
    def fake_approved(_c, ns, _pre, _pol, _ev, _app, _cr, _cf):
        if vars(ns).get("_revalidate_only"):
            return 0
        print("status: preparing")
        state["changed"] = True
        state["rev"] = "r2"
        hold_rc = base_mod.recheck_ledger_before_execution(core, ns, "/tmp/l.jsonl")
        if hold_rc:
            return hold_rc
        print("merged")
        return 0
    buf = io.StringIO()
    try:
        lc._landing_inputs, lc._landing_policy = fake_inputs, fake_policy
        lc._review_evidence_with_cap, lc._landing_review_approval, lc._approved_landing = fake_ev, fake_app, fake_approved
        base_mod.bounded_file_lock = noop_ctx
        base_mod.ledger_revision = lambda _s: state["rev"]
        cap_m.refresh_locked_scope = lambda _c, _inv=None: False
        rtr.admission_hold = lambda *_a, **_k: ("hold landing; identity drift" if state["changed"] and c["kind"] == "admission" else None)
        rtr.observe_landing_gate = lambda _c, _a, _p, _pol, rc: rc
        rtr._active_state = lambda _c: None
        snap_m.ledger_snapshot, snap_m.invalidate_active, snap_m.active_for = noop_ctx, (lambda _p: None), (lambda _p: None)
        with contextlib.redirect_stdout(buf):
            rc = lc.land_check_cmd(core, a)
    finally:
        (lc._landing_inputs, lc._landing_policy, lc._review_evidence_with_cap,
         lc._landing_review_approval, lc._approved_landing,
         base_mod.bounded_file_lock, base_mod.ledger_revision,
         cap_m.refresh_locked_scope, rtr.admission_hold, rtr.observe_landing_gate, rtr._active_state,
         snap_m.ledger_snapshot, snap_m.invalidate_active, snap_m.active_for) = orig
    return [rc, buf.getvalue().splitlines()]

def op_f4(c):
    return [proj._valid_reminder(line) for line in c["lines"]]

OPS = {"f1": op_f1, "f4": op_f4}
print(json.dumps([OPS[k](p) for k, p in json.load(sys.stdin)]))
`;

function makeGate(emit: (l: string) => void): CompositorGate {
  const gate: CompositorGate = {
    lastReason: null,
    landingDecision: null,
    protocolReminder: null,
    deferReminder: () => undefined,
    hold(reason, action) {
      gate.lastReason = reason;
      if (action !== undefined && action !== null && action !== "") emit(`action: ${action}`);
      return 3;
    },
  };
  return gate;
}

function runF1Ts(args: Record<string, unknown>, kind: "finding" | "admission"): [number, string[]] {
  const out: string[] = [];
  let [rev, changed] = ["r1", false];
  const recheck: RecheckPorts = {
    lock: (_dl, w) => w(),
    revision: () => rev,
    refreshLocked: () => undefined,
  };
  const ports: CompositorPorts<{ head: string }, { ok: boolean }> = {
    out: (l) => out.push(l),
    env: {},
    monotonic: () => 0,
    defaultLedgerPath: () => "/tmp/l.jsonl",
    queueStatus: () => 0,
    reviewFix: (_a, h) => `fix ${h}`,
    recheck,
    withSnapshot: (_p, w) =>
      w({
        refreshIfChanged: () => false,
        invalidate: () => undefined,
        ensureLoaded: () => undefined,
      }),
    landingInputs: (ns) => ({
      gate: makeGate((l) => out.push(l)),
      replay: ns,
      clearing: false,
      item: null,
      prepared: null,
    }),
    landingPolicy: () => ({ assets: ASSETS, repo: "github.com/o/r", ledgerPath: "/tmp/l.jsonl" }),
    refreshLockedScope: () => false,
    admissionHold: () => (changed && kind === "admission" ? "hold landing; identity drift" : null),
    readReviewEntries: () => [],
    protocolReminder: () => () => null,
    capLandingRecovery: () => ({ stopped: null, recovery: null, final: null }),
    reviewEvidence: ([, pre], _capR, emit) => {
      if (changed && kind === "finding") {
        emit("finding: F99 blocking");
        pre.gate.lastReason = "review-findings";
        emit("action: hold landing; blocking finding F99");
        return 3;
      }
      return { head: "a".repeat(40) };
    },
    reviewApproval: () => ({ ok: true }),
    confirmObservedStatus: () => 3,
    approvedLanding: ([ns], _ev, _app, _cap, emit) => {
      if (ns["_revalidate_only"] === true) return 0;
      emit("status: preparing");
      changed = true;
      rev = "r2";
      const held = recheckLedger(ns, recheck);
      if (held !== null) {
        if (held.action !== null) emit(`action: ${held.action}`);
        return held.rc;
      }
      emit("merged");
      return 0;
    },
  };
  const rc = landCheckCmd({ ...args }, ports);
  return [rc, out];
}

void test("F1 & F4: real-Python differential parity for revalidation line order (one-call & receipt) and regex EOL", () => {
  const f1Cases: Array<{ a: Record<string, unknown>; kind: "finding" | "admission" }> = [
    {
      a: {
        ref: "github.com/o/r#12",
        target: "github.com/o/r#12",
        adapter: "/opt/adp",
        operation: "merge",
        receipt: null,
        risk: "high",
        repo: "/repo",
        repo_name: "github.com/o/r",
        ledger: "/tmp/l.jsonl",
      },
      kind: "finding",
    },
    {
      a: {
        ref: "github.com/o/r#12",
        target: "github.com/o/r#12",
        adapter: "/opt/adp",
        operation: "merge",
        receipt: "r.json",
        risk: "high",
        repo: "/repo",
        repo_name: "github.com/o/r",
        ledger: "/tmp/l.jsonl",
      },
      kind: "finding",
    },
    {
      a: {
        ref: "github.com/o/r#12",
        target: "github.com/o/r#12",
        adapter: "/opt/adp",
        operation: "merge",
        receipt: null,
        risk: "high",
        repo: "/repo",
        repo_name: "github.com/o/r",
        ledger: "/tmp/l.jsonl",
      },
      kind: "admission",
    },
    {
      a: {
        ref: "github.com/o/r#12",
        target: "github.com/o/r#12",
        adapter: "/opt/adp",
        operation: "merge",
        receipt: "r.json",
        risk: "high",
        repo: "/repo",
        repo_name: "github.com/o/r",
        ledger: "/tmp/l.jsonl",
      },
      kind: "admission",
    },
  ];
  const f4Lines = [
    "1. git -C /tmp/repo show",
    "1. git -C /tmp/repo diff",
    "1. git -C /tmp/repo range-diff",
    "1. git -C /tmp/repo show$",
    "1. orch.py land-check --plan",
    "1. orch.py --harness codex land-check --plan",
    "1. orch.py land-check --plan$",
    "1. orch.py land-check --plan --adapter /tmp/a",
  ];
  const ops: Array<[string, Record<string, unknown>]> = [
    ...f1Cases.map((c): [string, Record<string, unknown>] => ["f1", c]),
    ["f4", { lines: f4Lines }],
  ];
  const py = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    input: JSON.stringify(ops),
    encoding: "utf8",
  });
  assert.equal(py.status, 0, py.stderr);
  const expected = JSON.parse(py.stdout) as unknown[];

  for (const [i, c] of f1Cases.entries()) {
    const got = runF1Ts(c.a, c.kind);
    assert.deepEqual(
      got,
      expected[i],
      `F1 case #${i} (${c.kind}, receipt=${String(c.a["receipt"])})`,
    );
    // Confirm exact ordering: status: preparing MUST precede the revalidation hold line.
    assert.equal(got[0], 3);
    assert.equal(got[1][0], "status: preparing");
    const last = got[1].at(-1) ?? "";
    if (c.a["receipt"] === null) assert.ok(last.startsWith("held: "), last);
    else assert.ok(last.startsWith("action: hold landing; "), last);
  }
  assert.deepEqual(f4Lines.map(validReminder), expected[f1Cases.length]);
});

void test("F2 (Check #62): silent deferrals and invalid deadline holds precede lock creation", () => {
  const cases: Array<{
    name: string;
    args: Record<string, unknown>;
    over: Partial<CompositorPorts>;
    deadlineHold?: boolean;
  }> = [
    {
      name: "capLandingRecovery Defer in receipt mode",
      args: {
        ref: "github.com/o/r#12",
        adapter: "github",
        operation: "merge",
        receipt: "r.json",
        risk: "high",
      },
      over: {
        capLandingRecovery: () => {
          throw new Defer("unsupported cap shape");
        },
      },
    },
    {
      name: "capLandingRecovery Defer in one-call mode",
      args: { ref: "github.com/o/r#12", adapter: "github", operation: "merge", risk: "high" },
      over: {
        capLandingRecovery: () => {
          throw new Defer("unsupported cap shape");
        },
      },
    },
    {
      name: "precheck (finishPlan/oneCallPlan) Defer in receipt mode",
      args: {
        ref: "github.com/o/r#12",
        adapter: "github",
        operation: "merge",
        receipt: "r.json",
        risk: "high",
      },
      over: {
        precheck: () => {
          throw new Defer("unsupported finishPlan shape");
        },
      },
    },
    {
      name: "non-number _wait_checks_deadline holds before snapshot/lock",
      deadlineHold: true,
      args: {
        ref: "github.com/o/r#12",
        adapter: "github",
        operation: "merge",
        receipt: "r.json",
        wait_checks: true,
        _wait_checks_deadline: "bad",
      },
      over: { withSnapshot: () => assert.fail("invalid deadline opened a snapshot") },
    },
  ];

  for (const tc of cases) {
    const [lines, sideEffects] = [[] as string[], [] as string[]];
    const args = structuredClone(tc.args);
    const snap = structuredClone(args);
    const ports: CompositorPorts = {
      out: (l) => {
        if (tc.deadlineHold === true) assert.deepEqual(args, snap);
        lines.push(l);
      },
      env: {},
      monotonic: () => 10,
      defaultLedgerPath: () => "/tmp/l.jsonl",
      queueStatus: () => 0,
      reviewFix: (_a, h) => h,
      recheck: {
        lock: (_dl, w) => (sideEffects.push("LOCKFILE"), w()),
        revision: () => "r1",
        refreshLocked: () => undefined,
      },
      withSnapshot: (_p, w) =>
        w({
          refreshIfChanged: () => false,
          invalidate: () => undefined,
          ensureLoaded: () => undefined,
        }),
      landingInputs: (ns) => ({
        gate: makeGate((l) => lines.push(l)),
        replay: ns,
        clearing: false,
        item: { repo: "github.com/o/r", itemId: "12" },
        prepared: {
          item: { repo: "github.com/o/r", itemId: "12" },
          state: {
            repo: "github.com/o/r",
            target: "github.com/o/r#12",
            base: "a".repeat(40),
            base_ref: "main",
            head: "b".repeat(40),
          },
        },
      }),
      landingPolicy: () => ({ assets: ASSETS, repo: "github.com/o/r", ledgerPath: "/tmp/l.jsonl" }),
      reportGithubCi: () => void sideEffects.push("GITHUB_CI"),
      prepareReviewsLockDir: () => void sideEffects.push("MKDIR"),
      refreshLockedScope: () => false,
      admissionHold: () => null,
      readReviewEntries: () => [],
      protocolReminder: () => () => null,
      capLandingRecovery: () => ({ stopped: null, recovery: null, final: null }),
      reviewEvidence: () => ({ ok: true }),
      reviewApproval: () => ({ ok: true }),
      confirmObservedStatus: () => 3,
      approvedLanding: () => 0,
      ...tc.over,
    };
    if (tc.deadlineHold === true) {
      assert.equal(landCheckCmd(args, ports), 3, tc.name);
      assert.deepEqual(lines, [
        "action: hold landing; rerun land-check with a fresh wait-checks budget",
      ]);
      assert.deepEqual(args, { ...snap, _last_hold_reason: "checks-pending" });
    } else {
      assert.throws(() => landCheckCmd(args, ports), Defer, tc.name);
      assert.deepEqual(lines, [], `${tc.name}: unexpected output`);
      assert.deepEqual(args, snap, `${tc.name}: args were mutated on Defer`);
    }
    assert.deepEqual(sideEffects, [], `${tc.name}: unexpected side effects`);
  }

  // Even a late Defer inside approvedLanding in receipt mode must NOT mutate caller's `a` or emit output.
  const lateLines: string[] = [];
  const lateArgs: Record<string, unknown> = {
    ref: "PR-1",
    receipt: "r.json",
    operation: "merge",
    risk: "low",
  };
  const lateSnap = structuredClone(lateArgs);
  const latePorts: CompositorPorts = {
    out: (l) => lateLines.push(l),
    env: {},
    monotonic: () => 0,
    defaultLedgerPath: () => "/tmp/l.jsonl",
    queueStatus: () => 0,
    reviewFix: (_a, h) => h,
    recheck: { lock: (_dl, w) => w(), revision: () => "r1", refreshLocked: () => undefined },
    withSnapshot: (_p, w) =>
      w({
        refreshIfChanged: () => false,
        invalidate: () => undefined,
        ensureLoaded: () => undefined,
      }),
    landingInputs: (ns) => ({
      gate: makeGate((l) => lateLines.push(l)),
      replay: ns,
      clearing: false,
      item: null,
      prepared: null,
    }),
    landingPolicy: () => ({ assets: ASSETS, repo: "github.com/o/r", ledgerPath: "/tmp/l.jsonl" }),
    refreshLockedScope: () => false,
    admissionHold: () => null,
    readReviewEntries: () => [],
    protocolReminder: () => () => null,
    capLandingRecovery: () => ({ stopped: null, recovery: null, final: null }),
    reviewEvidence: () => ({ ok: true }),
    reviewApproval: () => ({ ok: true }),
    confirmObservedStatus: () => 3,
    approvedLanding: (_ctx, _ev, _app, _cap, emit) => {
      emit("buffered line");
      throw new Defer("late plan defer");
    },
  };
  assert.throws(() => checkLanding(lateArgs, latePorts), Defer);
  assert.deepEqual(lateLines, []);
  assert.deepEqual(lateArgs, lateSnap);
});

void test("F2 (Check #62): checkedReviews emits ZERO lines if a later deferred reminder throws Defer", () => {
  const emitted: string[] = [];
  const gate = makeGate((l) => emitted.push(l));
  gate.protocolReminder = () => "protocol advisory before";
  assert.throws(
    () =>
      checkedReviews(
        gate,
        (l) => emitted.push(l),
        (emit) => {
          emit("body line 1");
          gate.deferReminder(() => "first deferred advisory");
          emit("body line 2");
          gate.deferReminder(() => {
            throw new Defer("second reminder defers");
          });
          return 0;
        },
      ),
    Defer,
  );
  assert.deepEqual(
    emitted,
    [],
    "earlier reminders and body lines must not leak when a later reminder defers",
  );
});
