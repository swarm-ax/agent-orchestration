// Unit tests for B7a P6: land-check review gate I (`_landing_rows`, `_budget_ready`,
// `_hold_review_findings`, `_landing_review_evidence`, `pending_verification` #1769 with short
// `--base` counterexample, `#1716 v2` `linkedFindings`, and silent `Defer` before any side effect).
import assert from "node:assert/strict";
import { test } from "node:test";

import { LedgerAccessError } from "../review/ledger-read.ts";
import type { Entry } from "../review/ledger-read.ts";
import type { Recorded } from "../review/linked-findings.ts";
import type { ReviewOptions } from "../review/outcome.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import {
  budgetReady,
  holdReviewFindings,
  landingReviewEvidence,
  landingRows,
  reviewDecisions,
} from "./review-evidence.ts";
import type {
  LandingReviewEvidence,
  ReviewEvidenceHold,
  ReviewEvidenceInput,
  ReviewEvidencePorts,
} from "./review-evidence.ts";
import {
  applicableApprovals,
  checkLandingVerification,
  pendingVerification,
  validWaiver,
} from "./review-verification.ts";
import type { PendingVerificationInput } from "./review-verification.ts";
import { LandingError } from "./stop.ts";

const B0 = "0".repeat(40);
const B1 = "1".repeat(40);
const B2 = "2".repeat(40);
const H1 = "a".repeat(40);
const H2 = "b".repeat(40);
const H3 = "c".repeat(40);
const REPO = "example";
const REF = "github.com/org/example#42";
const ISSUE = "github.com/org/example#7";
const OPTIONS: ReviewOptions = {
  max_rounds: 3,
  stop_on_regression: false,
  after_cap_blocking: ["security"],
  block_followups_before_cap: false,
  round_counting: "patch",
};

const toMap = (row: Row): Map<string, unknown> => new Map(Object.entries(row));
const entry = (pos: number, row: Row): Entry => [pos, toMap({ event: "review-round", ...row })];
const round = (runId: string, result: string, base: string, head: string, extra: Row = {}): Row => ({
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

function baseVerification(overrides: Partial<PendingVerificationInput> = {}): PendingVerificationInput {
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
  const res = pendingVerification(baseVerification({ rows: [gap1, gap2, cleanFull] }));
  assert.deepEqual(res, { pending: [], missingScope: null });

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
  const short7 = B2.slice(0, 7);
  const short12 = B2.slice(0, 12);
  let coversCalled = false;
  for (const shortBase of [short7, short12, B2.slice(0, 39)]) {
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

void test("pendingVerification (#1769): delta, same-family, own UNEXECUTED, rebaseError, and author run do not clear gaps", () => {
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
      baseVerification({
        rows: [gap, candidate],
        rebaseErrors: rebaseErrors ?? new Map(),
      }),
    );
    assert.equal(
      res.pending.some((row) => row.run_id === "r1"),
      true,
      label,
    );
  }
});

void test("checkLandingVerification: short --base holds, uppercase full --base clears, waiver waives, missing scope holds", () => {
  const gap = round("r1", "clean", B0, H1, { unexecuted: ["smoke"], implementer: "impl-a" });
  const cleanFull = round("r2", "clean", B2, H3);
  const common = {
    repoDir: "/tmp/repo",
    repo: REPO,
    ref: REF,
    assetsPath: "/tmp/assets.yaml",
    aliases: new Map<string, string>(),
    refs: new Set([REF]),
    rows: [gap, cleanFull],
    accepted: [] as readonly (readonly [number, Row])[],
    options: { ...OPTIONS, allow_authorized_exception: true },
    rebaseErrors: new Map<number, string>(),
    head: H3,
    clearing: false,
    approvals: [] as readonly unknown[],
    qualifies: () => true,
    authorFor: () => ({ model: "impl-a", role: "implementer" }),
    coversGap: () => false,
    committedScopeCommand: (ref: string, b: string, h: string) =>
      `orch.py scope --ref ${ref} --base ${b} --head ${h}`,
    fixCommand: (b: unknown, h: unknown) => `orch.py review-round --base ${String(b)} --head ${String(h)}`,
  };

  // Short --base never clears
  const shortRes = checkLandingVerification({ ...common, a: { base: B2.slice(0, 7) } });
  assert.equal(shortRes.kind, "hold");
  assert.equal(shortRes.stop.recorded, "required-verification");
  assert.match(shortRes.stop.action ?? "", /hold required verification \(smoke\)/);

  // Full uppercase --base lowercases and clears
  const fullUpper = checkLandingVerification({ ...common, a: { base: B2.toUpperCase() } });
  assert.equal(fullUpper.kind, "clear");

  // Missing scope when qualifies returns false and authorFor returns null
  const missingScope = checkLandingVerification({
    ...common,
    a: { base: B2 },
    qualifies: () => false,
    authorFor: () => null,
  });
  assert.equal(missingScope.kind, "hold");
  assert.match(missingScope.stop.action ?? "", /record scope with orch\.py scope/);

  // Waiver clears when matching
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
  const waived = checkLandingVerification({
    ...common,
    a: { base: B2 },
    rows: [gap],
    approvals: [waiver],
  });
  assert.equal(waived.kind, "waived");
  assert.equal(waived.items[0], "smoke");
  assert.deepEqual(applicableApprovals([waiver, { ...waiver, approval: "https://other.invalid/1" }], { waived_verification: { waiver } }), [waiver]);
});

void test("landingRows: filters holdOnly, legacy refs, defers range-diff validation, rejects injected adjudications, defers adjudication_ids", () => {
  const cleanInferred = entry(1, round("r1", "clean", B0, H1, { repo: "inferred-repo" }));
  const blockingInferred = entry(2, round("r2", "findings", B0, H1, { repo: "inferred-repo", finding_classes: { security: 1 } }));
  const unexecInferred = entry(3, round("r3", "clean", B0, H1, { repo: "inferred-repo", unexecuted: ["tests"] }));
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

  // Injected _adjudications throws LandingError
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

  // adjudication_ids defers silently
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
  assert.equal(res.rows[0]?.head, H2);
  assert.equal(res.rows[0]?.dirty, false);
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

void test("holdReviewFindings: formats inherited/blocked lines with _capped, capRecovery, rebased resolution, and silent Defer", () => {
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

  // Rebased resolution when blocked only and all base != current[0]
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

  // Capped > 20 lines
  const many = Array.from({ length: 22 }, (_, i) => round(`r${i}`, "findings", B0, H1));
  const capped = holdReviewFindings({
    a: {},
    blocked: many,
    inherited: [],
    capRecovery: "cap",
    current: [B0, H1],
    verified: [],
    options: OPTIONS,
    full: false,
    chainPlan: null,
    rebasedResolutionAction: () => "",
    recoveryCommands: () => [],
  });
  assert.equal(capped.lines.length, 21);
  assert.equal(capped.lines[20], "… 2 more (rerun with --full)");
});

function makeEvidenceInput(
  rows: readonly Row[],
  overrides: Partial<ReviewEvidenceInput> = {},
  portOverrides: Partial<ReviewEvidencePorts> = {},
): ReviewEvidenceInput {
  const ports: ReviewEvidencePorts = {
    readRows: () => [...rows],
    authorRuns: () => new Set(),
    disqualifiedRuns: () => [],
    classifyResolutions: (r) => r.map((row, idx) => ({ ...row, _cap_round: idx + 1, _implementer_run: false })),
    checkedRangeDiffs: () => new Map(),
    landingReview: (classified) => ({
      reviews: classified.map((row, idx) => [idx + 1, row] as const),
      head: H2,
      inheritedFindings: [],
      chain: {},
    }),
    qualifiesVerification: () => true,
    authorFor: () => ({ model: "impl-a", role: "implementer" }),
    coversGap: () => false,
    committedScopeCommand: (ref, b, h) => `orch.py scope --ref ${ref} --base ${b} --head ${h}`,
    fixCommand: (b, h) => `orch.py review-round --base ${String(b)} --head ${String(h)}`,
    rebasedResolutionAction: () => "rebased",
    recoveryCommands: () => [],
    ...portOverrides,
  };
  return {
    a: { base: B1, head: H2, risk: "high", operation: "merge" },
    repoDir: "/tmp/repo",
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
    ports,
    ...overrides,
  };
}

void test("landingReviewEvidence (#1716 v2): linked issue finding holds until eligible --resolves clears it or foreign proves it belongs to another PR", () => {
  const issueFinding: Recorded = {
    at: 0,
    ref: ISSUE,
    row: round("iss-1", "findings", B1, H1, { ref: ISSUE, finding_classes: { security: 1 } }),
  };
  const cleanPr: Recorded = { at: 1, ref: REF, row: round("pr-1", "clean", B1, H2) };
  const resolvedPr: Recorded = {
    at: 2,
    ref: REF,
    row: round("pr-2", "clean", B1, H2, { resolves: ["iss-1"] }),
  };
  const fix = (runs: readonly string[]) =>
    `orch.py review-round --ref ${REF} ${runs.map((r) => `--resolves ${r}`).join(" ")}`;

  // Unresolved issue finding holds
  const held = landingReviewEvidence(
    makeEvidenceInput([cleanPr.row], {
      linked: {
        pr: [cleanPr],
        issues: [issueFinding],
        independence: { authors: new Set(), verifies: () => false },
        fixCommand: fix,
      },
    }),
  ) as ReviewEvidenceHold;
  assert.equal(held.kind, "hold");
  assert.equal(held.stop.recorded, "review-findings");
  assert.deepEqual(held.lines, [`review findings: iss-1 on ${ISSUE} at ${B1}..${H1}`]);
  assert.match(held.stop.action ?? "", /--resolves iss-1/);

  // Approved #1716 v2 difference: eligible --resolves clears the issue finding!
  const cleared = landingReviewEvidence(
    makeEvidenceInput([cleanPr.row, resolvedPr.row], {
      linked: {
        pr: [cleanPr, resolvedPr],
        issues: [issueFinding],
        independence: { authors: new Set(), verifies: () => false },
        fixCommand: fix,
      },
    }),
  ) as LandingReviewEvidence;
  assert.equal(cleared.kind, "evidence");
  assert.equal(cleared.head, H2);

  // Foreign proof ignores another PR's issue finding
  const foreignCleared = landingReviewEvidence(
    makeEvidenceInput([cleanPr.row], {
      linked: {
        pr: [cleanPr],
        issues: [issueFinding],
        foreign: (f) => f.row.run_id === "iss-1",
        independence: { authors: new Set(), verifies: () => false },
        fixCommand: fix,
      },
    }),
  ) as LandingReviewEvidence;
  assert.equal(foreignCleared.kind, "evidence");
  assert.equal(foreignCleared.ignoredLinked.length, 1);
  assert.equal(foreignCleared.ignoredLinked[0]?.run, "iss-1");
});

void test("landingReviewEvidence: silent Defer before any write, lockfile, or output on unsupported shapes", () => {
  const sideEffects: string[] = [];
  const issueFinding: Recorded = {
    at: 0,
    ref: ISSUE,
    row: round("iss-1", "findings", B1, H1, { ref: ISSUE, finding_classes: { security: 1 } }),
  };
  const cleanPr: Recorded = { at: 1, ref: REF, row: round("pr-1", "clean", B1, H2) };
  // Missing fixCommand for linked finding triggers Defer silently
  assert.throws(
    () =>
      landingReviewEvidence(
        makeEvidenceInput(
          [cleanPr.row],
          {
            linked: {
              pr: [cleanPr],
              issues: [issueFinding],
              independence: { authors: new Set(), verifies: () => false },
            },
          },
          {
            reviewAdvisory: () => {
              sideEffects.push("advisory");
            },
          },
        ),
      ),
    Defer,
  );
  assert.deepEqual(sideEffects, []);

  // LedgerAccessError maps to review-ledger hold
  const ledgerHold = landingReviewEvidence(
    makeEvidenceInput([], {}, {
      readRows: () => {
        throw new LedgerAccessError("EACCES");
      },
    }),
  ) as ReviewEvidenceHold;
  assert.equal(ledgerHold.kind, "hold");
  assert.equal(ledgerHold.stop.recorded, "review-ledger");
});
