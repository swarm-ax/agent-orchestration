// Unit tests and Architect #52 point 3 counterexample for B7a P8a land-check compositor (Part of #617).
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import {
  checkedReviews,
  checkLanding,
  decideReviews,
  formatReminders,
  landCheckCmd,
  landOneCall,
  projectLanding,
  REMINDER_UNAVAILABLE,
  revalidateLedgerDecision,
  reviewEvidenceWithCap,
  runIsolatedAdvisories,
  validReminder,
  type CompositorGate,
  type CompositorPolicy,
  type CompositorPorts,
  type CompositorPreflight,
} from "./entry-p8.ts";
import {
  executeOneCall,
  ForgeEncodingError,
  LandingSettled,
  PyOSError,
  PyTimeoutError,
  recheckLedger,
  sameRevision,
  type RecheckPorts,
} from "./forge/entry.ts";
import {
  decision as finishDecision,
  finish as runFinish,
  RANGE as FINISH_RANGE,
  SAVED,
} from "./forge/finish-fakes.test.ts";
import {
  A,
  ADMISSION,
  B as ONCE_B,
  dict,
  H as ONCE_H,
  RANGE,
  setup as setupOnce,
} from "./forge/once-fakes.test.ts";

const ASSETS = parseYaml("preferences:\n  landing:\n    github_check_evidence: true\n") as YamlMap;

function makeGate(emit: (line: string) => void): CompositorGate & {
  holds: Array<[string, string | null | undefined, boolean | undefined]>;
} {
  const holds: Array<[string, string | null | undefined, boolean | undefined]> = [];
  const gate: CompositorGate & { holds: typeof holds } = {
    lastReason: null,
    landingDecision: null,
    protocolReminder: null,
    holds,
    deferReminder: () => undefined,
    hold(reason: string, action?: string | null, record = true): number {
      gate.lastReason = reason;
      holds.push([reason, action, record]);
      if (action !== undefined && action !== null && action !== "") emit(`action: ${action}`);
      return 3;
    },
  };
  return gate;
}

function makePreflight(
  a: Record<string, unknown>,
  emit: (line: string) => void,
  overrides: Partial<CompositorPreflight> = {},
): CompositorPreflight {
  return {
    gate: makeGate(emit),
    replay: { ...a },
    clearing: false,
    item: null,
    prepared: null,
    ...overrides,
  };
}

function makePolicy(overrides: Partial<CompositorPolicy> = {}): CompositorPolicy {
  return { assets: ASSETS, repo: "github.com/o/r", ledgerPath: "/tmp/ledger.jsonl", ...overrides };
}

function makePorts(
  lines: string[],
  overrides: Partial<CompositorPorts<{ head: string }, { ok: boolean }>> = {},
): CompositorPorts<{ head: string }, { ok: boolean }> & { events: string[] } {
  const events: string[] = [];
  const emit = (line: string) => void lines.push(line);
  const recheck: RecheckPorts = {
    lock: (_dl, work) => (events.push("lock"), work()),
    revision: () => "r1",
    refreshLocked: () => void events.push("refreshLocked"),
  };
  return {
    events,
    out: emit,
    env: {},
    monotonic: () => 100,
    defaultLedgerPath: () => "/tmp/ledger.jsonl",
    queueStatus: () => (events.push("queueStatus"), 0),
    reviewFix: (_a, head) => `orch.py review-round --head ${head}`,
    recheck,
    withSnapshot: (_path, work) =>
      work({
        refreshIfChanged: () => false,
        invalidate: () => void events.push("invalidate"),
        ensureLoaded: () => void events.push("ensureLoaded"),
      }),
    landingInputs: (a) => makePreflight(a, emit),
    landingPolicy: () => makePolicy(),
    refreshLockedScope: () => false,
    admissionHold: () => null,
    readReviewEntries: () => [],
    protocolReminder: () => () => null,
    capLandingRecovery: () => ({ stopped: null, recovery: null, final: null }),
    reviewEvidence: () => ({ head: ONCE_H }),
    reviewApproval: () => ({ ok: true }),
    confirmObservedStatus: () => (events.push("confirmObserved"), 3),
    approvedLanding: (_ctx, _ev, _app, _cap, out) => (out("action: land now"), 0),
    ...overrides,
  };
}

void test("landCheckCmd: --plan defers silently with zero output, zero writes, and unmutated args", () => {
  const lines: string[] = [];
  const ports = makePorts(lines);
  const args: Record<string, unknown> = {
    ref: "github.com/o/r#12",
    risk: "high",
    plan: true,
    operation: "merge",
  };
  const snapshot = structuredClone(args);
  assert.throws(() => landCheckCmd(args, ports), Defer);
  assert.deepEqual(lines, []);
  assert.deepEqual(ports.events, []);
  assert.deepEqual(args, snapshot);
});

void test("landCheckCmd: invalid --queue-confirmation stops before --status or --plan; --status delegates", () => {
  const lines: string[] = [];
  const ports = makePorts(lines);
  const rc = landCheckCmd({ queue_confirmation: "pending", adapter: "github", plan: true }, ports);
  assert.equal(rc, 3);
  assert.equal(lines.length, 1);
  assert.ok(lines[0]?.startsWith("action: hold landing; use --queue-confirmation") === true);
  assert.deepEqual(ports.events, []);

  lines.length = 0;
  assert.equal(landCheckCmd({ status: true }, ports), 0);
  assert.deepEqual(ports.events, ["queueStatus"]);
});

void test("Architect #52 point 3 counterexample: new ledger finding written before merge HOLDS landing", () => {
  let revision = "rev-clean-1";
  let newFindingWritten = false;
  const recheckEvents: string[] = [];
  const recheckPorts: RecheckPorts = {
    lock: (_dl, work) => (recheckEvents.push("reviews-lock"), work()),
    revision: () => revision,
    refreshLocked: () => void recheckEvents.push("snapshot-refreshed"),
  };
  const once = setupOnce({
    forge: (op) => {
      if (op === "status") return dict({ status: "not admitted" });
      if (op === "read") {
        // Concurrent reviewer appends a new blocking finding to the ledger BEFORE merge!
        newFindingWritten = true;
        revision = "rev-finding-2";
      }
      return dict(RANGE);
    },
  });
  const lines: string[] = [];
  const a: Record<string, unknown> = { ...A, base: ONCE_B, head: ONCE_H };
  const ports = makePorts(lines, {
    recheck: recheckPorts,
    landingInputs: (ns) =>
      makePreflight(ns, (line) => lines.push(line), {
        prepared: {
          item: { repo: "github.com/o/r", itemId: "12" },
          state: {
            repo: "github.com/o/r",
            target: "github.com/o/r#12",
            base: ONCE_B,
            base_ref: "main",
            head: ONCE_H,
          },
        },
      }),
    reviewEvidence: ([_ns, pre], _capR, emit) => {
      if (newFindingWritten) {
        emit("finding: F99 blocking");
        return pre.gate.hold("review-findings", "hold landing; fix new blocking finding F99");
      }
      return { head: ONCE_H };
    },
    approvedLanding: ([ns], _ev, _app, _cap, emit) => {
      if (ns["_revalidate_only"] === true) return 0;
      const stop = executeOneCall(
        { ...once.ports, recheck: (rNs, _ledger, dl) => recheckLedger(rNs, recheckPorts, dl) },
        ns,
        {
          current: dict(RANGE),
          useQueue: false,
          attestation: null,
          inputs: { merged_result_check: null },
          admission: ADMISSION,
        },
      );
      if (stop.action !== null) emit(`action: ${stop.action}`);
      return stop.rc;
    },
  });

  const rc = landCheckCmd(a, ports);
  assert.equal(rc, 3, "landing MUST hold when a new finding appears before merge");
  assert.ok(recheckEvents.includes("snapshot-refreshed"), "recheck must refresh snapshot");
  assert.ok(
    !once.events.some((e) => e[0] === "write" || e[1] === "merge" || e[1] === "queue"),
    `no forge mutation or pending marker may run after new finding: ${JSON.stringify(once.events)}`,
  );
  assert.ok(
    lines.some((l) => l.includes("fix new blocking finding F99")),
    `expected finding hold in output: ${JSON.stringify(lines)}`,
  );
});

void test("Architect #52 point 3: receipt-mode finishLanding runs recheckLedger and holds on new finding", () => {
  let rev = "rev-1";
  let findingAdded = false;
  const recheckPorts: RecheckPorts = {
    lock: (_dl, work) => work(),
    revision: () => rev,
    refreshLocked: () => undefined,
  };
  const a: Record<string, unknown> = {
    ...SAVED,
    _landing_evidence_revision: "rev-1",
    _revalidate_ledger_decision: () =>
      findingAdded
        ? {
            rc: 3,
            action: "hold landing; new finding in receipt mode",
            recorded: "review-findings",
            lastReason: "review-findings",
          }
        : null,
  };
  const res = runFinish(
    a,
    finishDecision(),
    {},
    {
      forge: (op: string) => {
        if (op === "read") {
          findingAdded = true;
          rev = "rev-2";
        }
        return dict(FINISH_RANGE);
      },
      recheck: () => recheckLedger(a, recheckPorts),
    },
  );
  const got = res.got as { rc: number; action: string | null };
  assert.equal(got.rc, 3);
  assert.equal(got.action, "hold landing; new finding in receipt mode");
  assert.ok(!res.events.some((e) => e[1] === "merge"));
});

void test("recheckLedger: benign append succeeds; 8 concurrent changes hold continuously", () => {
  assert.equal(sameRevision(["a", 1], ["a", 1]), true);
  assert.equal(sameRevision(["a", 1], ["a", 2]), false);

  let rev = 1;
  let revalidations = 0;
  const ports: RecheckPorts = {
    lock: (_dl, work) => work(),
    revision: () => `r${rev}`,
    refreshLocked: () => undefined,
  };
  const a: Record<string, unknown> = {
    _landing_evidence_revision: "r0",
    _revalidate_ledger_decision: () => ((revalidations += 1), null),
  };
  let stableCalled = false;
  assert.equal(
    recheckLedger(a, ports, undefined, () => {
      stableCalled = true;
    }),
    null,
  );
  assert.equal(revalidations, 1);
  assert.equal(stableCalled, true);
  assert.equal(a["_landing_evidence_revision"], "r1");

  const churnPorts: RecheckPorts = {
    lock: (_dl, work) => work(),
    revision: () => `r${++rev}`,
    refreshLocked: () => undefined,
  };
  const held = recheckLedger(a, churnPorts);
  assert.ok(held !== null);
  assert.equal(held.rc, 3);
  assert.equal(
    held.action,
    "hold landing; review ledger changed continuously during verification; rerun land-check",
  );
});

void test("checkLanding: reviews_lock errors, admissionHold, clearing, github CI, wait-checks, observed", () => {
  const lines: string[] = [];
  const a1: Record<string, unknown> = { ref: "PR-1", risk: "low" };
  assert.equal(
    checkLanding(
      a1,
      makePorts(lines, {
        recheck: {
          lock: () => {
            throw new PyTimeoutError("timed out");
          },
          revision: () => "r1",
          refreshLocked: () => undefined,
        },
      }),
    ),
    3,
  );
  assert.equal(a1["_last_hold_reason"], "checks-pending");

  const a2: Record<string, unknown> = { ref: "PR-1", risk: "low" };
  assert.equal(
    checkLanding(
      a2,
      makePorts(lines, {
        recheck: {
          lock: () => {
            throw new PyOSError("EACCES");
          },
          revision: () => "r1",
          refreshLocked: () => undefined,
        },
      }),
    ),
    3,
  );
  assert.equal(a2["_last_hold_reason"], "review-ledger");

  const a3: Record<string, unknown> = { ref: "PR-1", risk: "low" };
  assert.equal(
    checkLanding(
      a3,
      makePorts(lines, {
        refreshLockedScope: () => true,
        admissionHold: () => "hold landing; identity mismatch",
      }),
    ),
    3,
  );
  assert.equal(a3["_last_hold_reason"], "review-identity");

  // Clearing skips reviews_lock and _revalidate_ledger_decision.
  const a4: Record<string, unknown> = { ref: "PR-1", risk: "low", clear_followup: "PR-1" };
  const pClear = makePorts(lines, {
    landingInputs: (ns) => makePreflight(ns, (l) => lines.push(l), { clearing: true }),
    approvedLanding: ([_ns, pre]) => pre.gate.hold("followup-clear-missing", "hold landing; clear"),
  });
  assert.equal(checkLanding(a4, pClear), 3);
  assert.equal(a4["_revalidate_ledger_decision"], undefined);
  assert.equal(a4["_last_hold_reason"], "followup-clear-missing");

  // GitHub check evidence + wait-checks deadline + git deadline wrapper.
  let ciReported = false;
  let gitDeadlineSeen: number | undefined;
  const a5: Record<string, unknown> = {
    ref: "github.com/o/r#12",
    adapter: "github",
    operation: "merge",
    wait_checks: true,
  };
  const pGh = makePorts(lines, {
    env: { AO_WAIT_CHECKS_BUDGET_SECONDS: "42" },
    monotonic: () => 100,
    withGitDeadline: (dl, work) => ((gitDeadlineSeen = dl), work()),
    landingInputs: (ns) =>
      makePreflight(ns, (l) => lines.push(l), {
        prepared: {
          item: { repo: "github.com/o/r", itemId: "12" },
          state: {
            repo: "github.com/o/r",
            target: "github.com/o/r#12",
            base: ONCE_B,
            base_ref: "main",
            head: ONCE_H,
          },
        },
      }),
    reportGithubCi: () => {
      ciReported = true;
    },
  });
  assert.equal(checkLanding(a5, pGh), 0);
  assert.equal(ciReported, true);
  assert.equal(gitDeadlineSeen, 142);

  // Direct helper calls: reviewEvidenceWithCap, decideReviews, revalidateLedgerDecision, projectLanding.
  const pre = makePreflight(a5, (l) => lines.push(l));
  const pol = makePolicy();
  assert.equal(projectLanding(0, "run-1", true).typedNextAction, "land");
  assert.equal(reviewEvidenceWithCap([a5, pre, pol], pGh, () => undefined)[1], null);
  assert.equal(
    decideReviews(
      [{ ...a5, _observed_landing: ["queued", ONCE_H] }, pre, pol],
      pGh,
      () => undefined,
    ),
    3,
  );
  assert.ok(pGh.events.includes("confirmObserved"));
  assert.equal(revalidateLedgerDecision([a5, pre, pol], pGh), null);
  const router = {
    admissionHold: (repo: string | null) => (repo === null ? "name the project" : null),
    bundle: () => null,
  };
  const inferred = { ...pol, repo: "inferred", fixedRepo: false, router };
  assert.equal(revalidateLedgerDecision([a5, pre, inferred], pGh)?.rc, 3);
  assert.equal(revalidateLedgerDecision([a5, pre, { ...inferred, fixedRepo: true }], pGh), null);
});

void test("checkedReviews, validReminder, runIsolatedAdvisories, formatReminders, and landOneCall", () => {
  assert.equal(validReminder("chained merge abc123"), true);
  assert.equal(validReminder("action: spoofed"), false);
  assert.equal(validReminder("secret=hunter2"), false);
  assert.equal(validReminder("path /etc/passwd"), false);
  assert.equal(validReminder("1. orch.py land-check --plan --repo /tmp/r --adapter /tmp/a"), true);
  assert.deepEqual(runIsolatedAdvisories(projectLanding(0), [() => "ok note"]), ["ok note"]);
  assert.deepEqual(formatReminders(projectLanding(0), [() => "ok note"], "advisory: "), [
    "advisory: ok note",
  ]);

  // checkedReviews suppresses all output on Defer and interleaves reminders otherwise.
  const out: string[] = [];
  const g = makeGate((l) => out.push(l));
  assert.throws(
    () =>
      checkedReviews(
        g,
        (l) => out.push(l),
        (emit) => {
          emit("should not flush");
          throw new Defer("late defer");
        },
      ),
    Defer,
  );
  assert.deepEqual(out, []);

  const out2: string[] = [];
  g.protocolReminder = () => ["proto-1", 123 as unknown as string];
  const rc = checkedReviews(
    g,
    (l) => out2.push(l),
    (emit) => {
      emit("before");
      g.deferReminder(() => "mid-note");
      emit("after");
      return 0;
    },
  );
  assert.equal(rc, 0);
  assert.equal(out2[0], `advisory: ${REMINDER_UNAVAILABLE}`);
  assert.deepEqual(out2.slice(1), ["before", "advisory: mid-note", "after"]);

  // landOneCall handles LandingSettled and silent Defer with unmutated args.
  const settledLines: string[] = [];
  assert.equal(
    landOneCall(
      { ref: "github.com/o/r#12", adapter: "github", operation: "merge" },
      { out: (l) => settledLines.push(l), reviewFix: () => "fix" },
      () => {
        throw new LandingSettled("queued");
      },
    ),
    0,
  );
  assert.deepEqual(settledLines, ["queued"]);

  const deferArgs: Record<string, unknown> = { ref: "github.com/o/r#12", operation: "merge" };
  const deferLines: string[] = [];
  assert.throws(
    () =>
      landOneCall(deferArgs, { out: (l) => deferLines.push(l), reviewFix: () => "fix" }, () => {
        throw new Defer("plan");
      }),
    Defer,
  );
  assert.deepEqual(deferLines, []);
  assert.equal(deferArgs["target"], undefined);
});

void test("the pre-lock probe cannot replace the recorder's review inputs", () => {
  const seen: unknown[] = [];
  const gate = makeGate(() => undefined);
  gate.setInputs = (inputs) => void seen.push(inputs);
  const ports = makePorts([], {
    landingInputs: (a) => makePreflight(a, () => undefined, { gate }),
    precheck: ([, pre]) => pre.gate.setInputs?.({ probe: true }),
    reviewEvidence: ([, pre]) => {
      pre.gate.setInputs?.({ reviewed: true });
      return { head: ONCE_H };
    },
  });
  assert.equal(landCheckCmd({ ref: "item-1", risk: "low" }, ports), 0);
  assert.deepEqual(seen, [{ reviewed: true }]);
});

void test("plan and one-call preserve invariant diagnostics before ledger writes", () => {
  const error = new ForgeEncodingError("invalid input");
  const fail = (): never => {
    throw error;
  };
  for (const mode of ["plan", "precheck", "cap", "reportGithubCi"]) {
    const lines: string[] = [];
    const ports = makePorts(lines, {
      env: { AO_ALLOW_PYTHON: "0" },
      landingInputs: (a) =>
        makePreflight(a, (l) => lines.push(l), {
          prepared: {
            item: { repo: "github.com/o/r", itemId: "12" },
            state: {
              repo: "github.com/o/r",
              target: "github.com/o/r#12",
              base: ONCE_B,
              base_ref: "main",
              head: ONCE_H,
            },
          },
        }),
      precheck: () => {
        if (mode === "precheck") fail();
      },
      ...(mode === "cap" ? { capLandingRecovery: fail } : {}),
      reportGithubCi: fail,
      prepareReviewsLockDir: () => assert.fail("unexpected write"),
    });
    const args = mode === "plan" ? { plan: true } : { operation: "merge", adapter: "github" };
    assert.equal(landCheckCmd(args, ports, fail), 1);
    assert.deepEqual(lines, error.lines());
    assert.deepEqual(ports.events, []);
  }
});
