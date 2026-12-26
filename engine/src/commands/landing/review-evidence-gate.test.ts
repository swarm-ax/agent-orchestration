import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { LedgerAccessError, MalformedRowError } from "../review/ledger-read.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import {
  checkLandingVerification,
  collectLinkedRounds,
  evaluateLinkedFindings,
  LandingAdviceError,
  landingFixCommand,
  landingReviewEvidence,
  reviewDiscovery,
  reviewExceptionMatches,
  suspiciousRepo,
  type CheckVerificationInput,
  type LandingReviewEvidenceInput,
  type LandingReviewEvidencePorts,
} from "./entry-p6b.ts";
import { PyOSError } from "./forge/errors.ts";
import { pyJsonLoads, type PyObject } from "./forge/py-json.ts";

const [B0, B1, B2] = ["0".repeat(40), "1".repeat(40), "2".repeat(40)];
const [H1, H2, H3] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const [REPO, REF, PLAIN_PR, PLAIN_ISSUE] = [
  "example",
  "github.com/org/example#42",
  "pr-42",
  "issue-7",
];
const OPTIONS = {
  max_rounds: 3,
  stop_on_regression: false,
  after_cap_blocking: ["security"] as readonly string[],
  block_followups_before_cap: false,
  round_counting: "patch",
  allow_authorized_exception: true,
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
const emptyYaml = (): YamlMap => parseYaml("{}") as YamlMap;

function verifInput(overrides: Partial<CheckVerificationInput> = {}): CheckVerificationInput {
  return {
    a: { base: B2, head: H3, ref: REF },
    repoDir: "/tmp/repo",
    repo: REPO,
    ref: REF,
    itemRef: REF,
    checkoutRef: () => REF,
    legacyItemRef: null,
    aliases: new Map(),
    options: OPTIONS,
    approvalAssets: emptyYaml(),
    defaultAssets: "/tmp/assets.yaml",
    clearing: false,
    rows: [],
    accepted: [],
    head: H3,
    rebaseErrors: new Map(),
    qualifies: (row) => row.relation !== "same-family",
    authorFor: () => ({ model: "impl-a", role: "implementer" }),
    coversGap: () => false,
    ...overrides,
  };
}

export function evidenceInput(
  entries: readonly (readonly [number, PyObject])[],
  overrides: Partial<LandingReviewEvidenceInput> = {},
  portOverrides: Partial<LandingReviewEvidencePorts> = {},
): LandingReviewEvidenceInput {
  return {
    a: { base: B2, head: H3, ref: REF, risk: "medium" },
    repoDir: "/tmp/repo",
    defaultAssets: "/tmp/assets.yaml",
    prepared: null,
    itemRef: REF,
    localTip: null,
    clearing: false,
    full: false,
    capRecovery: null,
    policy: {
      repo: REPO,
      ref: REF,
      names: new Set([REPO]),
      trustedNames: new Set([REPO]),
      aliases: new Map(),
      options: OPTIONS,
      required: false,
      signal: "none",
      attestation: null,
      legacyItem: null,
      assets: emptyYaml(),
      approvalAssets: emptyYaml(),
    },
    ports: {
      readEntries: () => entries,
      authorRuns: () => new Set(),
      authorRunsForRef: () => new Set(),
      disqualifiedRuns: () => [],
      classifyResolutions: (rows, authors) =>
        rows.map((r) => ({
          ...r,
          _implementer_run: typeof r.run_id === "string" && authors.has(r.run_id),
        })),
      loadCatalog: () => new Map([["models", []]]),
      authorReceipts: () => () => null,
      checkedRangeDiffs: () => new Map(),
      landingReview: (classified) => ({
        reviews: classified.map((row, idx) => [idx + 1, row] as const),
        head: H3,
        inheritedFindings: [],
        lines: [],
      }),
      verify: {
        qualifies: (row) => row.relation !== "same-family",
        coversGap: () => false,
        checkoutRef: () => REF,
      },
      findings: {
        rebasedResolutionAction: () => "review the full range",
        recoveryCommands: () => [{ text: "orch.py review-round --ref r" }],
      },
      ...portOverrides,
    },
    ...overrides,
  };
}

void test("helpers: reviewDiscovery, suspiciousRepo, landingFixCommand", () => {
  assert.equal(reviewDiscovery({}), null);
  assert.deepEqual(reviewDiscovery({ available: "a:m1, b:m2 , " }), ["a:m1", "b:m2"]);
  assert.deepEqual(reviewDiscovery({ review_discovery: "", available: "a:m1" }), []);
  assert.equal(suspiciousRepo("example"), false);
  for (const bad of ["", "unknown", ".hidden", "t3-abcdef", "wt-123", "repo-deadbeef"])
    assert.equal(suspiciousRepo(bad), true);
  const fix = landingFixCommand(
    { cmd: "land-check", assets: "/tmp/a.yaml" },
    { repoDir: "/tmp/repo", repo: REPO, ref: REF, base: B2, head: H3, resolves: ["r1", "r2"] },
  );
  assert.equal(fix.includes("--resolves r1 --resolves r2") && fix.includes("--from-report"), true);
});

void test("verification orchestrator: #1769 clear, short --base hold, YamlMap waiver, missing scope, and hold action", () => {
  const waiver = {
    repo: "alias-old",
    ref: REF,
    base: B2,
    head: H3,
    approval: "https://example.invalid/w/1",
    verification: ["matrix", "smoke"],
  };
  assert.equal(
    reviewExceptionMatches(waiver, REPO, new Set([REF]), new Map([["alias-old", REPO]]), [B2, H3]),
    true,
  );
  assert.equal(
    reviewExceptionMatches(waiver, REPO, new Set(["other"]), new Map([["alias-old", REPO]]), [
      B2,
      H3,
    ]),
    false,
  );

  const gap = round("g1", "findings", B0, H1, {
    finding_classes: { "follow-up": 1 },
    unexecuted: ["matrix"],
    implementer: "impl-x",
  });
  const cleanFull = round("c1", "clean", B2, H3);
  assert.deepEqual(checkLandingVerification(verifInput({ rows: [gap, cleanFull] })), {
    kind: "clear",
  });

  const shortHeld = checkLandingVerification(
    verifInput({
      a: { base: B2.slice(0, 7), head: H3, ref: REF },
      rows: [gap, cleanFull],
      coversGap: () => {
        throw new Error("short --base must never reach coversGap");
      },
    }),
  );
  assert.equal(shortHeld.kind, "hold");
  assert.equal(shortHeld.stop.recorded, "required-verification");
  assert.equal(shortHeld.stop.action?.includes("--implementer impl-x"), true);

  const approvalYaml = parseYaml(
    `preferences:\n  review:\n    authorized_exceptions:\n` +
      `      - {repo: ${REPO}, ref: "${REF}", base: "${B2}", head: "${H3}", approval: "https://example.invalid/w/1", verification: [matrix, smoke]}\n`,
  ) as YamlMap;
  const waived = checkLandingVerification(
    verifInput({ rows: [gap], approvalAssets: approvalYaml }),
  );
  assert.equal(waived.kind, "waived");
  assert.deepEqual(waived.lines, [
    "required verification waiver: same-family-only evidence for matrix; owner waiver https://example.invalid/w/1",
  ]);
  const waivedQuiet = checkLandingVerification(
    verifInput({ rows: [gap], approvalAssets: approvalYaml, clearing: true }),
  );
  assert.equal(waivedQuiet.kind, "waived");
  assert.deepEqual(waivedQuiet.lines, []);

  const missing = checkLandingVerification(
    verifInput({ rows: [gap, cleanFull], qualifies: () => false, authorFor: () => null }),
  );
  assert.equal(missing.kind, "hold");
  assert.equal(missing.stop.action?.includes("record scope with orch.py scope"), true);

  const noWaiver = checkLandingVerification(
    verifInput({ rows: [gap], options: { ...OPTIONS, allow_authorized_exception: false } }),
  );
  assert.equal(noWaiver.kind, "hold");
  assert.equal(
    noWaiver.stop.action?.includes(
      "after the owner enables Review-options.allow_authorized_exception on the target",
    ),
    true,
  );
});

void test("linkedFindings (#1716 v2): linked, foreign, and approved resolved-issue clear", () => {
  const entries = [
    entry(
      1,
      round("iss-1", "findings", B1, H1, { ref: PLAIN_ISSUE, finding_classes: { security: 1 } }),
    ),
    entry(2, round("pr-1", "clean", B1, H2, { ref: PLAIN_PR })),
    entry(3, round("pr-2", "clean", B1, H2, { ref: PLAIN_PR, resolves: ["iss-1"] })),
  ];
  const collected = collectLinkedRounds(
    entries,
    { ref: PLAIN_PR, names: new Set([REPO]), aliases: new Map() },
    [PLAIN_ISSUE],
    false,
  );
  const req = {
    a: { base: B1, ref: PLAIN_PR },
    repoDir: "/tmp/repo",
    repo: REPO,
    ref: PLAIN_PR,
    head: H2,
    options: OPTIONS,
    independence: { authors: new Set<string>(), verifies: () => false },
  };
  const held = evaluateLinkedFindings({
    ...req,
    pr: collected.pr.slice(0, 1),
    issues: collected.issues,
  });
  assert.equal(held.kind, "hold");
  assert.equal(held.stop.action?.includes("--resolves iss-1"), true);
  assert.equal(
    evaluateLinkedFindings({ ...req, pr: collected.pr, issues: collected.issues }).kind,
    "clear",
  );
  const foreignRes = evaluateLinkedFindings({
    ...req,
    pr: collected.pr.slice(0, 1),
    issues: collected.issues,
    foreign: (f) => f.row.run_id === "iss-1",
  });
  assert.equal(foreignRes.kind, "clear");
  assert.equal(foreignRes.ignoredLinked.length, 1);
});

void test("landingReviewEvidence: missing-range, 2-pass rows, candidate bind, CAP=10, and linked findings", () => {
  const missingRange = landingReviewEvidence(
    evidenceInput([], {
      a: { ref: REF, risk: "high" },
      policy: { ...evidenceInput([]).policy, required: true },
    }),
  );
  assert.equal(missingRange.kind, "hold");
  assert.equal(missingRange.stop.recorded, "missing-range");

  const inferredBlocked = entry(
    1,
    round("inf-1", "findings", B2, H3, { repo: "inferred-repo", finding_classes: { security: 1 } }),
  );
  const trustedClean = entry(2, round("tr-1", "clean", B2, H3, { repo: REPO }));
  const twoPass = landingReviewEvidence(
    evidenceInput([inferredBlocked, trustedClean], {
      policy: {
        ...evidenceInput([]).policy,
        names: new Set([REPO, "inferred-repo"]),
        trustedNames: new Set([REPO]),
      },
    }),
  );
  assert.equal(twoPass.kind, "hold");
  assert.deepEqual(twoPass.lines, ["review findings: inf-1"]);

  const dirtyClean = entry(1, round("c1", "clean", B2, H1, { dirty: true }));
  const bound = landingReviewEvidence(
    evidenceInput(
      [dirtyClean],
      {},
      {
        landingReview: (classified) => ({
          reviews: [[1, { ...classified[0], candidate_sha256: "abc", head: H3, dirty: false }]],
          head: H3,
          inheritedFindings: [],
          lines: [],
        }),
      },
    ),
  );
  assert.equal(bound.kind, "evidence");
  const first = bound.evidence.rows[0];
  assert.ok(first !== undefined);
  assert.equal(first.head, H3);
  assert.equal(first.dirty, false);

  const many = Array.from({ length: 14 }, (_, i) =>
    entry(i + 1, round(`f${i}`, "findings", B2, H3, { finding_classes: { security: 1 } })),
  );
  const capped = landingReviewEvidence(evidenceInput(many));
  assert.equal(capped.kind, "hold");
  assert.equal(capped.lines.length, 11);
  assert.equal(capped.lines[10], "… 4 more (rerun with --full)");

  const linkedEntries = [
    entry(
      1,
      round("iss-1", "findings", B2, H1, { ref: PLAIN_ISSUE, finding_classes: { security: 1 } }),
    ),
    entry(2, round("pr-1", "clean", B2, H3, { ref: PLAIN_PR })),
  ];
  const baseLinked = {
    a: { base: B2, head: H3, ref: PLAIN_PR, risk: "medium" },
    itemRef: PLAIN_PR,
    policy: { ...evidenceInput([]).policy, ref: PLAIN_PR },
    linked: { issueRefs: [PLAIN_ISSUE] },
  };
  assert.equal(landingReviewEvidence(evidenceInput(linkedEntries, baseLinked)).kind, "hold");
  const resolved = landingReviewEvidence(
    evidenceInput(
      [
        ...linkedEntries,
        entry(3, round("pr-2", "clean", B2, H3, { ref: PLAIN_PR, resolves: ["iss-1"] })),
      ],
      baseLinked,
    ),
  );
  assert.equal(resolved.kind, "evidence");
});

void test("landingReviewEvidence: errors, projection, review-identity, and silent Defer on __proto__", () => {
  for (const err of [new LedgerAccessError("EACCES"), new PyOSError("boom")]) {
    const res = landingReviewEvidence(
      evidenceInput(
        [],
        {},
        {
          readEntries: () => {
            throw err;
          },
        },
      ),
    );
    assert.equal(res.kind, "hold");
    assert.equal(res.stop.recorded, "review-ledger");
  }
  const adviceErr = landingReviewEvidence(
    evidenceInput(
      [],
      { a: { base: B2, head: H3, ref: REF, plan: false }, repoDir: "/tmp/wt-deadbeef" },
      {
        readEntries: () => {
          throw new LandingAdviceError("record full review", ["step1", "step2"]);
        },
        evidenceProjection: () => ({
          requestTarget: "t",
          unresolvedItems: true,
          sameItems: false,
          hasCapDecision: false,
        }),
      },
    ),
  );
  assert.equal(adviceErr.kind, "hold");
  assert.equal(adviceErr.stop.recorded, null);
  assert.equal(adviceErr.stop.recovery, "step1 && step2");

  const malformed = landingReviewEvidence(
    evidenceInput(
      [],
      {},
      {
        readEntries: () => {
          throw new MalformedRowError("bad json");
        },
      },
    ),
  );
  assert.equal(malformed.kind, "hold");
  assert.equal(malformed.stop.recorded, "review-evidence");

  const idHold = landingReviewEvidence(
    evidenceInput(
      [entry(1, round("self-1", "clean", B2, H3))],
      {},
      {
        authorRuns: () => new Set(["self-1"]),
      },
    ),
  );
  assert.equal(idHold.kind, "hold");
  assert.equal(idHold.stop.recorded, "review-identity");

  const protoObj = JSON.parse('{"__proto__":{"polluted":true}}') as Record<string, unknown>;
  const protoMap = new Map<unknown, unknown>([["__proto__", "bad"]]);
  let called = false;
  assert.throws(
    () =>
      landingReviewEvidence(
        evidenceInput(
          [],
          { a: protoObj },
          {
            readEntries: () => {
              called = true;
              return [];
            },
          },
        ),
      ),
    Defer,
  );
  assert.throws(
    () => reviewExceptionMatches(protoObj, REPO, new Set([REF]), new Map(), [B2, H3]),
    Defer,
  );
  assert.throws(
    () => reviewExceptionMatches(protoMap, REPO, new Set([REF]), new Map(), [B2, H3]),
    Defer,
  );
  assert.throws(
    () =>
      checkLandingVerification(
        verifInput({
          rows: [protoObj],
          qualifies: () => {
            called = true;
            return true;
          },
        }),
      ),
    Defer,
  );
  assert.throws(
    () =>
      evaluateLinkedFindings({
        a: protoObj,
        repoDir: "/tmp/repo",
        repo: REPO,
        ref: PLAIN_PR,
        head: H3,
        options: OPTIONS,
        pr: [],
        issues: [],
      }),
    Defer,
  );
  assert.equal(called, false);
});
