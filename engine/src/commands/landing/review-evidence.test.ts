// Unit tests for B7a P6a: land-check review gate I (`_landing_rows`, `_review_decisions`,
// `_budget_ready`, `_hold_review_findings`, `pending_verification` #1769 with short `--base`
// counterexample, `valid_waiver`, `applicable_approvals`, `#1716 v2` `linkedFindings`, and silent
// `Defer` before any write, lockfile, or output).
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import { pyJsonLoads, type PyObject } from "./forge/py-json.ts";
import { holdReviewFindings, landingLinkedFindings } from "./review-findings.ts";
import { budgetReady, landingRows, reviewDecisions } from "./review-rows-gate.ts";
import { pendingVerification, type PendingVerificationInput } from "./review-verification.ts";
import { applicableApprovals, validWaiver } from "./review-waiver.ts";
import { LandingError } from "./stop.ts";

type Row = Readonly<Record<string, unknown>>;

const B0 = "0".repeat(40);
const B1 = "1".repeat(40);
const B2 = "2".repeat(40);
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const H3 = "c".repeat(40);
const REPO = "example";
const REF = "github.com/org/example#42";
const PLAIN_PR = "pr-42";
const PLAIN_ISSUE = "issue-7";
const OPTIONS = {
  max_rounds: 3,
  stop_on_regression: false,
  after_cap_blocking: ["security"] as readonly string[],
  block_followups_before_cap: false,
  round_counting: "patch",
};

const entry = (pos: number, row: Row): readonly [number, PyObject] => [
  pos,
  pyJsonLoads(JSON.stringify({ event: "review-round", ...row })) as PyObject,
];
const round = (
  runId: string,
  result: string,
  base: string,
  head: string,
  extra: Row = {},
): Row => ({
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

function baseVerification(
  overrides: Partial<PendingVerificationInput> = {},
): PendingVerificationInput {
  return {
    landingRange: [B2, H3],
    rows: [],
    accepted: [],
    options: OPTIONS,
    rebaseErrors: new Map(),
    qualifies: (row) => row.relation !== "same-family",
    authorFor: () => ({ model: "impl-a", role: "implementer" }),
    coversGap: () => false,
    ...overrides,
  };
}

void test("pendingVerification (#1769): clean cross-family full review of landing range clears earlier gaps across rebases", () => {
  const gap1 = round("r1", "findings", B0, H1, {
    finding_classes: { "follow-up": 1 },
    unexecuted: ["regression matrix"],
  });
  const gap2 = round("r2", "findings", B1, H2, {
    finding_classes: { "follow-up": 1 },
    unexecuted: ["native bridge"],
  });
  const cleanFull = round("r3", "clean", B2, H3);
  assert.deepEqual(pendingVerification(baseVerification({ rows: [gap1, gap2, cleanFull] })), {
    pending: [],
    missingScope: null,
  });

  const laterGap = round("r4", "findings", B2, H3, {
    finding_classes: { "follow-up": 1 },
    unexecuted: ["new matrix"],
  });
  const after = pendingVerification(baseVerification({ rows: [gap1, gap2, cleanFull, laterGap] }));
  assert.deepEqual(
    after.pending.map((row) => row.run_id),
    ["r4"],
  );
});

void test("pendingVerification (#1769 counterexample): short --base SHA NEVER matches landing range or clears prior gaps", () => {
  const gap = round("r1", "findings", B0, H1, {
    finding_classes: { "follow-up": 1 },
    unexecuted: ["regression matrix"],
  });
  const cleanFull = round("r2", "clean", B2, H3);
  let coversCalled = false;
  for (const shortBase of [B2.slice(0, 7), B2.slice(0, 12), B2.slice(0, 39)]) {
    const res = pendingVerification(
      baseVerification({
        landingRange: [shortBase, H3],
        rows: [gap, cleanFull],
        coversGap: () => {
          coversCalled = true;
          return true;
        },
      }),
    );
    assert.deepEqual(
      res.pending.map((row) => row.run_id),
      ["r1"],
      `short --base ${shortBase} must never match examined base ${B2}`,
    );
  }
  assert.equal(coversCalled, false, "short --base must never reach coversGap");
});

void test("pendingVerification (#1769): delta, same-family, own UNEXECUTED, rebaseError, author run, and missing scope", () => {
  const gap = round("r1", "findings", B0, H1, {
    finding_classes: { "follow-up": 1 },
    unexecuted: ["regression matrix"],
  });
  const nonClearing: readonly (readonly [string, Row, ReadonlyMap<number, string>?])[] = [
    ["delta", round("r2", "clean", B2, H3, { delta_from: H2 })],
    ["same-family", round("r2", "clean", B2, H3, { relation: "same-family" })],
    ["own UNEXECUTED", round("r2", "clean", B2, H3, { unexecuted: ["extra"] })],
    ["rebase error", round("r2", "clean", B2, H3), new Map([[2, "bad range-diff"]])],
    ["author run", round("r2", "clean", B2, H3, { _implementer_run: true })],
    ["other range", round("r2", "clean", B1, H2)],
  ];
  for (const [label, candidate, rebaseErrors] of nonClearing) {
    const res = pendingVerification(
      baseVerification({ rows: [gap, candidate], rebaseErrors: rebaseErrors ?? new Map() }),
    );
    assert.equal(
      res.pending.some((row) => row.run_id === "r1"),
      true,
      label,
    );
  }
  // Missing scope records examined range when qualifies is false and authorFor returns null
  const missing = pendingVerification(
    baseVerification({
      rows: [gap, round("r2", "clean", B2, H3)],
      qualifies: () => false,
      authorFor: () => null,
    }),
  );
  assert.deepEqual(missing.missingScope, [B2, H3]);
  // Malformed verification row throws LandingError
  assert.throws(
    () => pendingVerification(baseVerification({ rows: [{ unexecuted: ["x"] }] })),
    LandingError,
  );
});

void test("validWaiver & applicableApprovals (F2, F3): handles YamlMap from parseYaml, value equality, short base, and non-ASCII Defer", () => {
  const waiver = {
    repo: REPO,
    ref: REF,
    base: B2,
    head: H3,
    approval: "https://example.invalid/issues/99",
    verification: ["smoke"],
  };
  assert.equal(validWaiver(waiver), true);
  assert.equal(validWaiver({ ...waiver, base: B2.slice(0, 7) }), false);
  assert.equal(validWaiver({ ...waiver, extra: "nope" }), false);
  assert.throws(() => validWaiver({ ...waiver, approval: "https://example.invalid/é" }), Defer);
  assert.throws(() => validWaiver({ ...waiver, ref: "pr-é" }), Defer);

  // F3: equal-but-distinct waiver objects match by Python value equality
  const copy = { ...waiver, verification: ["smoke"] };
  const other = { ...waiver, approval: "https://other.invalid/1" };
  assert.deepEqual(
    applicableApprovals([waiver, other], { waived_verification: { waiver: copy } }),
    [waiver],
  );

  // F2: real parseYaml YamlMap approvals work without failing open
  const parsed = parseYaml(
    `preferences:\n  review:\n    authorized_exceptions:\n` +
      `      - {repo: ${REPO}, ref: "${REF}", base: "${B2}", head: "${H3}", approval: "https://example.invalid/issues/99", verification: [smoke]}\n` +
      `      - {repo: ${REPO}, ref: "${REF}", base: "${B2}", head: "${H3}", approval: "https://other.invalid/2", verification: [other]}\n` +
      `      - {repo: ${REPO}, ref: "${REF}", base: "${B2}", head: "${H3}", approval: "https://plain.invalid/3"}\n`,
  ) as YamlMap;
  const prefs = parsed.get("preferences") as YamlMap;
  const rev = prefs.get("review") as YamlMap;
  const list = rev.get("authorized_exceptions") as unknown[];
  assert.equal(validWaiver(list[0]), true);
  assert.equal(validWaiver(list[2]), true);
  // Without waived_verification, verification-bearing YamlMaps are filtered out (must not fail open!)
  assert.equal((applicableApprovals(list, {}) as unknown[]).length, 1);
  // With plain waived_verification matching YamlMap list[0], both list[0] and non-verification list[2] stay
  const kept = applicableApprovals(list, { waived_verification: { waiver: copy } }) as unknown[];
  assert.equal(kept.length, 2);
  assert.equal(kept[0], list[0]);
  assert.equal(kept[1], list[2]);
});

void test("landingRows: filters holdOnly, legacy refs, defers range-diff validation, rejects injected adjudications, defers adjudication_ids", () => {
  const cleanInferred = entry(1, round("r1", "clean", B0, H1, { repo: "inferred-repo" }));
  const blockingInferred = entry(
    2,
    round("r2", "findings", B0, H1, { repo: "inferred-repo", finding_classes: { security: 1 } }),
  );
  const unexecInferred = entry(
    3,
    round("r3", "clean", B0, H1, { repo: "inferred-repo", unexecuted: ["tests"] }),
  );
  const trustedClean = entry(4, round("r4", "clean", B0, H1, { repo: REPO }));
  const rangeMalformed = entry(5, {
    ...round("r5", "clean", B0, H1, { repo: REPO }),
    scope: "range-diff",
    old_base: "bad-sha",
    old_head: H1,
  });

  const rows = landingRows({
    entries: [cleanInferred, blockingInferred, unexecInferred, trustedClean, rangeMalformed],
    ref: REF,
    names: new Set([REPO, "inferred-repo"]),
    trustedNames: new Set([REPO]),
    aliases: new Map(),
    options: OPTIONS,
    validate: true,
    legacy: false,
    holdOnly: true,
  });
  assert.deepEqual(
    rows.map((r) => r.run_id),
    ["r2", "r3", "r4", "r5"],
  );

  // Legacy ref matching cleans the ref key
  const legacyRows = landingRows({
    entries: [entry(1, round("l1", "clean", B0, H1, { ref: "  PR-99  " }))],
    ref: "PR-99",
    names: new Set([REPO]),
    trustedNames: new Set([REPO]),
    aliases: new Map(),
    options: OPTIONS,
    validate: false,
    legacy: true,
    holdOnly: false,
  });
  assert.deepEqual(
    legacyRows.map((r) => r.run_id),
    ["l1"],
  );

  assert.throws(
    () =>
      landingRows({
        entries: [entry(1, round("r1", "clean", B0, H1, { _adjudications: [] }))],
        ref: REF,
        names: new Set([REPO]),
        trustedNames: new Set([REPO]),
        aliases: new Map(),
        options: OPTIONS,
        validate: false,
        legacy: false,
        holdOnly: false,
      }),
    LandingError,
  );

  assert.throws(
    () =>
      landingRows({
        entries: [entry(1, round("r1", "clean", B0, H1, { adjudication_ids: ["adj-1"] }))],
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
});

void test("budgetReady & reviewDecisions: candidate binding does not mutate caller rows and _limit_run enforces recovery", () => {
  const original = round("r1", "clean", B0, H1, { dirty: true });
  const rows = [original];
  const accepted: readonly (readonly [number, Row])[] = [
    [1, { ...original, candidate_sha256: "deadbeef", head: H2, dirty: false }],
  ];
  const res = budgetReady(rows, accepted, "r1", "recovery text");
  assert.equal(original.head, H1);
  assert.equal(res.rows.at(0)?.head, H2);
  assert.equal(res.rows.at(0)?.dirty, false);
  assert.equal(res.ready.length, 1);

  assert.throws(() => budgetReady(rows, accepted, "other-run", "rerun cap"), LandingError);
  assert.throws(() => budgetReady(rows, accepted, "other-run", null), Defer);

  const dec = reviewDecisions(
    [
      [1, round("r1", "findings", B0, H1, { finding_classes: { security: 1 } })],
      [2, round("r2", "clean", B0, H1, { _implementer_run: true })],
      [3, round("r3", "clean", B0, H1)],
    ],
    OPTIONS,
  );
  assert.deepEqual(
    dec.blocked.map((r) => r.run_id),
    ["r1"],
  );
  assert.deepEqual(
    dec.accepted.map(([n]) => n),
    [3],
  );
});

void test("holdReviewFindings: formats inherited/blocked lines, _capped, capRecovery, rebased resolution, dirty lead, and silent Defer", () => {
  const inh = round("r1", "findings", B0, H1, { finding_classes: { security: 1 } });
  const blk = round("r2", "findings", B0, H1, { finding_classes: { security: 1 } });
  const res = holdReviewFindings({
    a: {},
    blocked: [inh, blk],
    inherited: [inh],
    capRecovery: "follow cap",
    current: [B1, H2],
    verified: [],
    options: OPTIONS,
    full: false,
    chainPlan: null,
    rebasedResolutionAction: () => "rebased",
    recoveryCommands: () => [],
  });
  assert.equal(res.stop.recorded, "review-findings");
  assert.equal(res.stop.action, "hold landing; follow cap");
  assert.deepEqual(res.lines, [`review findings: r1 on ${B0}..${H1}`, "review findings: r2"]);

  const rebased = holdReviewFindings({
    a: {},
    blocked: [blk],
    inherited: [],
    capRecovery: null,
    current: [B1, H2],
    verified: [],
    options: OPTIONS,
    full: false,
    chainPlan: null,
    rebasedResolutionAction: () => "review the full range",
    recoveryCommands: () => [],
  });
  assert.equal(rebased.stop.action, "hold landing; review the full range");

  const dirty = holdReviewFindings({
    a: {},
    blocked: [],
    inherited: [{ ...inh, dirty: true, _landing_target: [B1, H2] }],
    capRecovery: null,
    current: [B1, H2],
    verified: [],
    options: OPTIONS,
    full: false,
    chainPlan: null,
    rebasedResolutionAction: () => "",
    recoveryCommands: () => [{ text: "orch.py review-round" }],
  });
  assert.equal(dirty.stop.action?.includes("current evidence is from a dirty tree"), true);

  // F5: stops on the first dirty row even when it has no _landing_target (matching Python next())
  const dirtyNoTargetFirst = holdReviewFindings({
    a: {},
    blocked: [],
    inherited: [
      { ...inh, dirty: true },
      { ...inh, dirty: true, _landing_target: [B1, H2] },
    ],
    capRecovery: null,
    current: [B1, H2],
    verified: [],
    options: OPTIONS,
    full: false,
    chainPlan: null,
    rebasedResolutionAction: () => "",
    recoveryCommands: () => [{ text: "orch.py review-round" }],
  });
  assert.equal(dirtyNoTargetFirst.stop.action?.includes("verify the listed fixes"), true);

  // F1: CAP = 10 matching orch_core.py:160
  const many = Array.from({ length: 22 }, (_, i) => round(`r${i}`, "findings", B0, H1));
  const capBase = {
    a: {},
    blocked: many,
    inherited: [],
    capRecovery: "cap",
    current: [B0, H1] as readonly [string, string],
    verified: [],
    options: OPTIONS,
    chainPlan: null,
    rebasedResolutionAction: () => "",
    recoveryCommands: () => [],
  };
  const capped = holdReviewFindings({ ...capBase, full: false });
  assert.equal(capped.lines.length, 11);
  assert.equal(capped.lines[10], "… 12 more (rerun with --full)");
  assert.equal(holdReviewFindings({ ...capBase, full: true }).lines.length, 22);

  // Silent defer on non-string run_id before advisory callback runs
  const advisoryCalls: string[] = [];
  assert.throws(
    () =>
      holdReviewFindings({
        a: { plan: true },
        blocked: [{ ...blk, run_id: 12345 }],
        inherited: [],
        capRecovery: null,
        current: [B0, H1],
        verified: [],
        options: OPTIONS,
        full: false,
        chainPlan: "advisory",
        rebasedResolutionAction: () => "",
        recoveryCommands: () => [{ text: "cmd" }],
        reviewAdvisory: (a) => advisoryCalls.push(a),
      }),
    Defer,
  );
  assert.deepEqual(advisoryCalls, []);
});

void test("landingLinkedFindings (#1716 v2): holds until eligible --resolves clears or foreign proves another PR, defers silently on unsupported shapes", () => {
  const issueFinding = {
    at: 0,
    ref: PLAIN_ISSUE,
    row: round("iss-1", "findings", B1, H1, { ref: PLAIN_ISSUE, finding_classes: { security: 1 } }),
  };
  const cleanPr = {
    at: 1,
    ref: PLAIN_PR,
    row: round("pr-1", "clean", B1, H2, { ref: PLAIN_PR }),
  };
  const resolvedPr = {
    at: 2,
    ref: PLAIN_PR,
    row: round("pr-2", "clean", B1, H2, { ref: PLAIN_PR, resolves: ["iss-1"] }),
  };
  const fix = (runs: readonly string[]) =>
    `orch.py review-round --ref ${PLAIN_PR} ${runs.map((r) => `--resolves ${r}`).join(" ")}`;
  const independence = { authors: new Set<string>(), verifies: () => false };

  const held = landingLinkedFindings({
    a: { base: B1 },
    head: H2,
    options: OPTIONS,
    pr: [cleanPr],
    issues: [issueFinding],
    independence,
    fixCommand: fix,
  });
  assert.equal(held.kind, "hold");
  assert.equal(held.stop.recorded, "review-findings");
  assert.deepEqual(held.lines, [`review findings: iss-1 on ${PLAIN_ISSUE} at ${B1}..${H1}`]);
  assert.equal(held.stop.action?.includes("--resolves iss-1"), true);

  // Approved #1716 v2 difference: eligible --resolves clears the issue finding
  const cleared = landingLinkedFindings({
    a: { base: B1 },
    head: H2,
    options: OPTIONS,
    pr: [cleanPr, resolvedPr],
    issues: [issueFinding],
    independence,
    fixCommand: fix,
  });
  assert.equal(cleared.kind, "clear");

  // Foreign predicate ignores another PR's issue finding
  const foreignCleared = landingLinkedFindings({
    a: { base: B1 },
    head: H2,
    options: OPTIONS,
    pr: [cleanPr],
    issues: [issueFinding],
    foreign: (f) => f.row.run_id === "iss-1",
    independence,
    fixCommand: fix,
  });
  assert.equal(foreignCleared.kind, "clear");
  assert.equal(foreignCleared.ignoredLinked.length, 1);
  assert.equal(foreignCleared.ignoredLinked.at(0)?.run, "iss-1");

  // Silent Defer when fixCommand missing or ref non-plain
  assert.throws(
    () =>
      landingLinkedFindings({
        a: { base: B1 },
        head: H2,
        options: OPTIONS,
        pr: [cleanPr],
        issues: [issueFinding],
        independence,
      }),
    Defer,
  );
  assert.throws(
    () =>
      landingLinkedFindings({
        a: { base: B1 },
        head: H2,
        options: OPTIONS,
        pr: [cleanPr],
        issues: [{ ...issueFinding, ref: "github.com/org/example#7" }],
        independence,
        fixCommand: fix,
      }),
    Defer,
  );
});
