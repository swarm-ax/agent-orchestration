// Autonomous unit tests for review-round --land (O18-3, Part of #618): 0 Python calls.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import type { ReviewOptions } from "./outcome.ts";
import type { Row } from "./projection.ts";
import { Defer, direct, type Held } from "./report-text.ts";
import { runReviewRound } from "./review-round.ts";
import type { Finishing, Retries, RoundPorts } from "./review-round.ts";
import {
  emitHold,
  extractDetailAndAction,
  finishAndLand,
  validateLandArgs,
  type LandCheckRun,
} from "./round-land.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const REPO = "github.com/org/demo";
const REF = `${REPO}#42`;

const OPTS: ReviewOptions & Row = {
  max_rounds: 3,
  max_self_passes: 2,
  stop_on_regression: true,
  after_cap_blocking: ["security"],
  after_cap_nonblocking: ["follow-up", "accepted-risk"],
  block_followups_before_cap: false,
  round_counting: "patch",
  allow_authorized_exception: false,
};

function makeFinish(overrides: Partial<Finishing> = {}): Finishing {
  const assets = parseAssets("", "assets.yaml");
  assert.equal(assets.ok, true);
  return {
    a: { ref: REF, land: true, adapter: "./adapter", risk: "high" },
    path: "/tmp/ledger.jsonl",
    root: "/tmp/repo",
    repo: "demo",
    ref: REF,
    options: OPTS,
    selfLimit: 2,
    n: 1,
    recorded: {
      repo: "demo",
      ref: REF,
      run_id: "r1",
      role: "reviewer",
      result: "clean",
      base: BASE,
      head: HEAD,
      dirty: false,
    },
    row: { repo: "demo", ref: REF, run_id: "r1" },
    snapshot: undefined,
    total: 0,
    rung: undefined,
    threshold: 5,
    ci: { lines: [], failed: [], fixes: [] },
    fixRound: false,
    assets: assets.assets,
    ...overrides,
  };
}

const makeOut = (lines: string[], committed?: () => void): Held => ({
  ...direct((l) => lines.push(l)),
  commit: () => committed?.(),
});

const retries: Retries = {
  retry: (_row, _runs) => "orch.py review-round --retry",
  fixRetry: (_row) => "orch.py review-round --fix-retry",
};

void test("validateLandArgs rejects --self, --cap, --brief, --text-only, --close-and-redesign and missing --adapter", () => {
  assert.equal(validateLandArgs({ land: false }), undefined);
  assert.equal(validateLandArgs({}), undefined);

  const expectedInvalid =
    "action: --land requires an independent review round; remove --land or record the review round first";
  for (const flag of ["self_review", "cap", "brief", "text_only", "close_and_redesign"] as const) {
    assert.deepEqual(validateLandArgs({ land: true, [flag]: true, adapter: "./a" }), {
      rc: 1,
      line: expectedInvalid,
    });
  }

  const expectedMissing =
    "held:adapter-required: --land requires --adapter ADAPTER; " +
    "action: rerun the original review-round command with --adapter ADAPTER (or omit --land to record only)";
  assert.deepEqual(validateLandArgs({ land: true }), { rc: 3, line: expectedMissing });
  assert.deepEqual(validateLandArgs({ land: true, adapter: "" }), { rc: 3, line: expectedMissing });
  assert.equal(validateLandArgs({ land: true, adapter: "./adapter" }), undefined);
});

void test("extractDetailAndAction and emitHold match Python parsing and formatting", () => {
  assert.deepEqual(extractDetailAndAction([], "fallback"), ["landing held", "fallback"]);
  assert.deepEqual(
    extractDetailAndAction(["info", "held: checks pending; action: wait; action: extra"], "fb"),
    ["checks pending", "wait; action: extra"],
  );
  assert.deepEqual(
    extractDetailAndAction(["action: hold landing; stale range; retry with orch.py retry"], "fb"),
    ["stale range", "orch.py retry"],
  );
  assert.deepEqual(extractDetailAndAction(["action: blocked; rerun orch.py again"], "fb"), [
    "blocked",
    "orch.py again",
  ]);
  assert.deepEqual(
    extractDetailAndAction(["action: cap reached; run orch.py review-round --cap"], "fb"),
    ["cap reached", "orch.py review-round --cap"],
  );
  assert.deepEqual(extractDetailAndAction(["action: fix the findings"], "fb"), [
    "fix the findings",
    "fb",
  ]);
  assert.deepEqual(extractDetailAndAction(["  plain message  "], "fb"), ["plain message", "fb"]);

  const waited: string[] = [];
  assert.equal(
    emitHold(["line1"], "checks-pending", "required checks running", "wait", (l) => waited.push(l)),
    3,
  );
  assert.deepEqual(waited, ["line1", "waiting_checks: required checks running; action: wait"]);

  const waitedByDetail: string[] = [];
  assert.equal(
    emitHold([], "landing-hold", "wait for required checks to finish", "poll", (l) =>
      waitedByDetail.push(l),
    ),
    3,
  );
  assert.deepEqual(waitedByDetail, [
    "waiting_checks: wait for required checks to finish; action: poll",
  ]);

  const heldLines: string[] = [];
  assert.equal(
    emitHold(["p"], "ci-failed", "red CI", "fix CI", (l) => heldLines.push(l)),
    3,
  );
  assert.deepEqual(heldLines, ["p", "held:ci-failed: red CI; action: fix CI"]);
});

void test("finishAndLand holds findings, dirty, and red CI without invoking land-check", () => {
  const cases: readonly [string, Partial<Finishing>, string, readonly string[], string][] = [
    [
      "findings",
      {
        recorded: {
          repo: "demo",
          ref: REF,
          run_id: "r1",
          result: "findings",
          finding_classes: { security: 1 },
          base: BASE,
          head: HEAD,
          dirty: false,
        },
      },
      "continue",
      ["round: 1/3 for " + REF, "action: fix the findings and re-review the delta"],
      "held:continue: fix the findings and re-review the delta; action: orch.py review-round --fix-retry",
    ],
    [
      "dirty",
      {
        recorded: {
          repo: "demo",
          ref: REF,
          run_id: "r1",
          result: "clean",
          base: BASE,
          head: HEAD,
          dirty: true,
        },
      },
      "dirty-range",
      [
        "round: 1/3 for " + REF,
        "action: review the committed range from a clean tree before landing",
      ],
      "held:dirty-range: review the committed range from a clean tree before landing; action: orch.py review-round --retry",
    ],
    [
      "red_ci",
      { ci: { lines: ["ci: failed"], failed: ["lint"], fixes: [] } },
      "ci-failed",
      ["round: 1/3 for " + REF, "ci: failed", "action: fix failed checks: lint"],
      "held:ci-failed: fix failed checks: lint; action: orch.py review-round --retry",
    ],
  ];

  for (const [label, patch, gateReason, finishLines, expectedLast] of cases) {
    let landCalls = 0;
    const out: string[] = [];
    const rc = finishAndLand({
      finish: makeFinish(patch),
      retries,
      runFinish: (capture) => {
        for (const line of finishLines) capture.print(line);
        return { rc: 0, lastReason: gateReason };
      },
      runLandCheck: () => {
        landCalls++;
        return { rc: 0, lastReason: undefined };
      },
      out: makeOut(out),
    });
    assert.equal(rc, 3, label);
    assert.equal(landCalls, 0, `${label}: land-check must not be invoked`);
    assert.equal(out.at(-1), expectedLast, label);
  }
});

void test("finishAndLand invokes in-process land-check on clean and nonblocking rounds", () => {
  for (const terminal of ["queued", "merged"] as const) {
    const out: string[] = [];
    let seenArgs: Record<string, unknown> | undefined;
    const rc = finishAndLand({
      finish: makeFinish({
        a: {
          ref: REF,
          land: true,
          adapter: "./adapter",
          risk: "high",
          wait_checks: true,
          merge_method: "squash",
        },
      }),
      retries,
      runFinish: (capture) => {
        capture.print(`round: 1/3 for ${REF}`);
        capture.print("action: review complete");
        return { rc: 0, lastReason: undefined };
      },
      runLandCheck: (landArgs, print): LandCheckRun => {
        seenArgs = { ...landArgs };
        print(terminal);
        return { rc: 0, lastReason: undefined };
      },
      out: makeOut(out),
    });
    assert.equal(rc, 0, terminal);
    assert.deepEqual(out, [`round: 1/3 for ${REF}`, terminal]);
    assert.ok(seenArgs !== undefined);
    assert.equal(seenArgs.cmd, "land-check");
    assert.equal(seenArgs.operation, "merge");
    assert.equal(seenArgs.target, REF);
    assert.equal(seenArgs.risk, "high");
    assert.equal(seenArgs.base, BASE);
    assert.equal(seenArgs.head, HEAD);
    assert.equal(seenArgs.wait_checks, true);
    assert.equal(seenArgs.merge_method, "squash");
    assert.equal(seenArgs._checkout_option, true);
    assert.equal(seenArgs._identity_checkout, "/tmp/repo");
    assert.equal(seenArgs._repo_spelling, "/tmp/repo");
  }

  // Nonblocking round converts the final action line to advisory before landing.
  const nbOut: string[] = [];
  const nbRc = finishAndLand({
    finish: makeFinish({
      recorded: {
        repo: "demo",
        ref: REF,
        run_id: "r1",
        result: "clean",
        finding_classes: { "follow-up": 2 },
        base: BASE,
        head: HEAD,
        dirty: false,
      },
    }),
    retries,
    runFinish: (capture) => {
      capture.print(`round: 1/3 for ${REF}`);
      capture.print("action: record follow-up issues in the PR body");
      return { rc: 0, lastReason: undefined };
    },
    runLandCheck: (_args, print) => {
      print("queued");
      return { rc: 0, lastReason: undefined };
    },
    out: makeOut(nbOut),
  });
  assert.equal(nbRc, 0);
  assert.deepEqual(nbOut, [
    `round: 1/3 for ${REF}`,
    "advisory: record follow-up issues in the PR body",
    "queued",
  ]);
});

void test("finishAndLand translates land-check waiting_checks and held outcomes", () => {
  const waitOut: string[] = [];
  const waitRc = finishAndLand({
    finish: makeFinish(),
    retries,
    runFinish: (capture) => {
      capture.print(`round: 1/3 for ${REF}`);
      capture.print("action: review complete");
      return { rc: 0, lastReason: undefined };
    },
    runLandCheck: (_args, print) => {
      print("held: wait for required checks: Validate; action: rerun with --wait-checks");
      return { rc: 3, lastReason: "checks-pending" };
    },
    out: makeOut(waitOut),
  });
  assert.equal(waitRc, 3);
  assert.deepEqual(waitOut, [
    `round: 1/3 for ${REF}`,
    "waiting_checks: wait for required checks: Validate; action: rerun with --wait-checks",
  ]);

  const holdOut: string[] = [];
  const holdRc = finishAndLand({
    finish: makeFinish(),
    retries,
    runFinish: (capture) => {
      capture.print(`round: 1/3 for ${REF}`);
      capture.print("action: review complete");
      return { rc: 0, lastReason: undefined };
    },
    runLandCheck: (_args, print) => {
      print("note: high risk");
      print("held: cross-family review required; action: request a cross-family review");
      return { rc: 3, lastReason: "same-family" };
    },
    out: makeOut(holdOut),
  });
  assert.equal(holdRc, 3);
  assert.deepEqual(holdOut, [
    `round: 1/3 for ${REF}`,
    "note: high risk",
    "held:same-family: cross-family review required; action: request a cross-family review",
  ]);
});

void test("runReviewRound wires finishAndLand through ports.landCheck", () => {
  const out: string[] = [];
  let landInvoked = 0;
  let lastReason: string | undefined;
  const assets = parseAssets("", "assets.yaml");
  assert.equal(assets.ok, true);
  const ports: RoundPorts<{ readonly id: string }> = {
    print: (line) => out.push(line),
    home: "/tmp",
    isDir: () => true,
    defaultRepoDir: () => "/tmp/repo",
    compatibility: () => undefined,
    defaultAssets: () => "/tmp/assets.yaml",
    assets: () => ({ map: assets.assets, text: "" }),
    target: () => undefined,
    range: () => ({ base: BASE, head: HEAD, dirty: false, evidence: ["ci"] }),
    logRepo: () => "demo",
    checkoutRepo: () => "demo",
    defaultLedger: () => "/tmp/ledger.jsonl",
    admissionHold: () => undefined,
    now: () => "2026-12-29T12:00:00+00:00",
    gate: () => ({ id: "g1" }),
    hold: (_g, reason) => {
      lastReason = reason;
    },
    projectOptions: () => ({}),
    reviewOptions: () => OPTS,
    checkoutRef: (_r, ref) => ref,
    fixCommand: () => "orch.py review-round --fix",
    record: (input) => {
      input.beforeWrite?.();
      return {
        kind: "recorded",
        n: 1,
        row: { ...input.record, base: BASE, head: HEAD, dirty: false },
        record: input.record,
        ci: { lines: [], failed: [], fixes: [] },
        report: { snapshot: undefined, total: 0, rung: undefined },
        written: true,
        repeated: false,
        fixRound: false,
        earlier: [],
      };
    },
    finish: (_input, _gate, _retries, capture) => {
      lastReason = undefined;
      capture.print(`round: 1/3 for ${REF}`);
      capture.print("action: review complete");
      return 0;
    },
    gateLastReason: () => lastReason,
    landCheck: (_args, print) => {
      landInvoked++;
      print("queued");
      return { rc: 0, lastReason: undefined };
    },
  };
  const rc = runReviewRound(
    {
      ref: REF,
      run_id: "r1",
      result: "clean",
      base: BASE,
      head: HEAD,
      evidence: ["ci"],
      land: true,
      adapter: "./adapter",
      risk: "low",
    },
    ports,
  );
  assert.equal(rc, 0);
  assert.equal(landInvoked, 1);
  assert.deepEqual(out, [`round: 1/3 for ${REF}`, "queued"]);
});

void test("F1 safety net: Defer from runLandCheck is caught post-write and returns rc 3 with exact land-check action", () => {
  const out: string[] = [];
  const rc = finishAndLand({
    finish: makeFinish({
      a: { ref: REF, land: true, adapter: "./adapter", risk: "high", target: REF },
    }),
    retries,
    runFinish: (capture) => {
      capture.print(`round: 1/3 for ${REF}`);
      capture.print("action: review complete");
      return { rc: 0, lastReason: undefined };
    },
    runLandCheck: () => {
      throw new Defer("late landing defer");
    },
    out: makeOut(out),
  });
  assert.equal(rc, 3);
  assert.equal(out[0], `round: 1/3 for ${REF}`);
  const last = out.at(-1) ?? "";
  assert.ok(last.startsWith("held:landing-hold: "), last);
  assert.ok(last.includes("late landing defer"), last);
  assert.ok(last.includes("; action: orch.py land-check "), last);
  assert.ok(last.includes("--adapter ./adapter"), last);
});

void test("F2 gate ordering: finishAndLand commits held gate writes before calling runLandCheck", () => {
  const events: string[] = [];
  const out: string[] = [];
  const rc = finishAndLand({
    finish: makeFinish(),
    retries,
    runFinish: (capture) => {
      capture.print(`round: 1/3 for ${REF}`);
      capture.print("action: review complete");
      capture.write(() => void events.push("review-round-gate"));
      return { rc: 0, lastReason: undefined };
    },
    runLandCheck: (_args, print) => {
      events.push("land-check");
      print("queued");
      return { rc: 0, lastReason: undefined };
    },
    out: {
      print: (l) => void out.push(l),
      write: () => void events.push("queued-write"),
      commit: () => void events.push("commit"),
    },
  });
  assert.equal(rc, 0);
  assert.ok(
    events.indexOf("commit") >= 0 && events.indexOf("commit") < events.indexOf("land-check"),
    JSON.stringify(events),
  );
});
