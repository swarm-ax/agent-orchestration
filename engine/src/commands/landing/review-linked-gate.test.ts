import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { LedgerAccessError } from "../review/ledger-read.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import {
  checkLandingVerification,
  collectLinkedRounds,
  evaluateLinkedFindings,
  landingReviewEvidence,
  type CheckVerificationInput,
  type LandingReviewEvidenceInput,
  type LandingReviewEvidencePorts,
} from "./entry-p6b.ts";
import { LandingInvariant } from "./forge/errors.ts";
import { pyJsonLoads, type PyObject } from "./forge/py-json.ts";
import { sanitizeValue } from "./review-linked-gate.ts";

void test("linked metadata preserves __proto__ as data without inheriting approvals", () => {
  const nested = new Map([["approved", true]]);
  const row = sanitizeValue(new Map([["__proto__", nested]])) as Row;
  assert.equal(Object.hasOwn(row, "__proto__"), true);
  assert.equal(row.approved, undefined);
  assert.deepEqual(sanitizeValue(row), JSON.parse('{"__proto__":{"approved":true}}'));
  assert.throws(() => sanitizeValue(new Map([[1, true]])), LandingInvariant);
});

const [B0, B1, B2] = ["0".repeat(40), "1".repeat(40), "2".repeat(40)];
const [H1, H2, H3] = ["a".repeat(40), "b".repeat(40), "c".repeat(40)];
const [REPO, PR_REF, ISSUE_REF] = ["example", "pr-42", "issue-7"];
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
  ref: PR_REF,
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

function evIn(
  entries: readonly (readonly [number, PyObject])[],
  overrides: Partial<LandingReviewEvidenceInput> = {},
  portOverrides: Partial<LandingReviewEvidencePorts> = {},
): LandingReviewEvidenceInput {
  return {
    a: { base: B2, head: H3, ref: PR_REF, risk: "medium" },
    repoDir: "/tmp/repo",
    defaultAssets: "/tmp/assets.yaml",
    prepared: null,
    itemRef: PR_REF,
    localTip: null,
    clearing: false,
    full: false,
    capRecovery: null,
    policy: {
      repo: REPO,
      ref: PR_REF,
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
        checkoutRef: () => PR_REF,
      },
      findings: {
        rebasedResolutionAction: () => "review the full range",
        recoveryCommands: () => [{ text: "orch.py review-round --ref r" }],
      },
      ...portOverrides,
    },
    linked: { issueRefs: [ISSUE_REF] },
    ...overrides,
  };
}

void test("F1: linked independence disqualifies issue-row runs, checks authors with 0 PR rounds, and defers without authorRunsForRef", () => {
  const issFinding = entry(
    1,
    round("iss-1", "findings", B2, H1, { ref: ISSUE_REF, finding_classes: { security: 1 } }),
  );
  const issResolve = entry(
    2,
    round("iss-2", "clean", B2, H2, { ref: ISSUE_REF, resolves: ["iss-1"] }),
  );
  const prClean = entry(3, round("pr-1", "clean", B2, H3));

  // Case A: disqualified run recorded on the issue must NOT clear iss-1
  const disqRes = landingReviewEvidence(
    evIn(
      [issFinding, issResolve, prClean],
      {},
      {
        disqualifiedRuns: (rows) => (rows.some((r) => r.run_id === "iss-2") ? ["iss-2"] : []),
      },
    ),
  );
  assert.equal(disqRes.kind, "hold");
  assert.equal(disqRes.stop.recorded, "review-findings");
  assert.equal(disqRes.stop.action?.includes("--resolves iss-1"), true);

  // Case B1: author run recorded under issue ref when PR has 0 rounds must NOT clear iss-1
  const issueAuthorZeroPr = landingReviewEvidence(
    evIn(
      [issFinding, issResolve],
      {},
      { authorRunsForRef: (ref) => (ref === ISSUE_REF ? new Set(["iss-2"]) : new Set()) },
    ),
  );
  assert.equal(issueAuthorZeroPr.kind, "hold");
  assert.equal(issueAuthorZeroPr.stop.recorded, "review-findings");

  // Case B2: PR-ref authorRuns still consulted when PR has 0 rounds
  const prAuthorZeroPr = landingReviewEvidence(
    evIn([issFinding, issResolve], {}, { authorRuns: () => new Set(["iss-2"]) }),
  );
  assert.equal(prAuthorZeroPr.kind, "hold");
  assert.equal(prAuthorZeroPr.stop.recorded, "review-findings");

  // Silent Defer when neither explicit independence nor authorRunsForRef is provided
  assert.throws(
    () =>
      landingReviewEvidence(
        evIn([issFinding, issResolve, prClean], {}, { authorRunsForRef: undefined }),
      ),
    Defer,
  );
});

void test("F2: collectLinkedRounds accepts resolves only from trustedNames, deduplicates resolving runs, and keeps issue blockers undeduplicated", () => {
  const iss1 = entry(
    1,
    round("iss-1", "findings", B1, H1, { ref: ISSUE_REF, finding_classes: { security: 1 } }),
  );
  const basePol = {
    ref: PR_REF,
    names: new Set([REPO, "inferred-repo"]),
    trustedNames: new Set([REPO]),
    aliases: new Map(),
  };
  const evalReq = {
    a: { base: B1, ref: PR_REF },
    repoDir: "/tmp/repo",
    repo: REPO,
    ref: PR_REF,
    head: H2,
    options: OPTIONS,
    independence: { authors: new Set<string>(), verifies: () => false },
  };

  // Inferred-only repo resolves on PR must NOT clear iss-1
  const infPr = collectLinkedRounds(
    [
      iss1,
      entry(2, round("pr-inf", "clean", B1, H2, { repo: "inferred-repo", resolves: ["iss-1"] })),
    ],
    basePol,
    [ISSUE_REF],
    false,
  );
  assert.equal(evaluateLinkedFindings({ ...evalReq, ...infPr }).kind, "hold");

  // Inferred-only repo resolves on issue must NOT clear iss-1
  const infIss = collectLinkedRounds(
    [
      iss1,
      entry(
        2,
        round("iss-inf", "clean", B1, H2, {
          repo: "inferred-repo",
          ref: ISSUE_REF,
          resolves: ["iss-1"],
        }),
      ),
    ],
    basePol,
    [ISSUE_REF],
    false,
  );
  assert.equal(evaluateLinkedFindings({ ...evalReq, ...infIss }).kind, "hold");

  // Earlier clean resolving run superseded by later findings with same run_id must NOT clear iss-1
  const supPr = collectLinkedRounds(
    [
      iss1,
      entry(2, round("r1", "clean", B1, H2, { resolves: ["iss-1"] })),
      entry(3, round("r1", "findings", B1, H2, { finding_classes: { security: 1 } })),
    ],
    basePol,
    [ISSUE_REF],
    false,
  );
  assert.equal(evaluateLinkedFindings({ ...evalReq, ...supPr }).kind, "hold");

  // Issue blocking row re-recorded clean with same run_id stays open (undeduplicated blockers)
  const undedup = collectLinkedRounds(
    [iss1, entry(2, round("iss-1", "clean", B1, H2, { ref: ISSUE_REF, resolves: ["iss-1"] }))],
    basePol,
    [ISSUE_REF],
    false,
  );
  assert.equal(evaluateLinkedFindings({ ...evalReq, ...undedup }).kind, "hold");
});

void test("F3: linked pass holds only on open issue findings, never re-judging PR rows", () => {
  const cleanIssue = entry(10, round("iss-clean", "clean", B2, H3, { ref: ISSUE_REF }));

  // Case 1: owner-waived UNEXECUTED on PR + clean issue round -> passes
  const waiverYaml = parseYaml(
    `preferences:\n  review:\n    authorized_exceptions:\n` +
      `      - {repo: ${REPO}, ref: "${PR_REF}", base: "${B2}", head: "${H3}", approval: "https://example.invalid/w/1", verification: [matrix]}\n`,
  ) as YamlMap;
  const prGap = entry(
    1,
    round("p1", "findings", B2, H3, {
      finding_classes: { "follow-up": 1 },
      unexecuted: ["matrix"],
    }),
  );
  const waived = landingReviewEvidence(
    evIn([prGap, cleanIssue], {
      policy: { ...evIn([]).policy, approvalAssets: waiverYaml },
    }),
  );
  assert.equal(waived.kind, "evidence");

  // Case 2: #1769-cleared UNEXECUTED on PR + clean issue round -> passes
  const oldGap = entry(
    1,
    round("p1", "findings", B0, H1, {
      finding_classes: { "follow-up": 1 },
      unexecuted: ["matrix"],
    }),
  );
  const fullClean = entry(2, round("p2", "clean", B2, H3));
  const cleared1769 = landingReviewEvidence(evIn([oldGap, fullClean, cleanIssue]));
  assert.equal(cleared1769.kind, "evidence");

  // Case 3: p1 findings re-recorded clean with same run_id + clean issue round -> passes
  const p1Bad = entry(1, round("p1", "findings", B2, H3, { finding_classes: { security: 1 } }));
  const p1Good = entry(2, round("p1", "clean", B2, H3));
  const reRecorded = landingReviewEvidence(evIn([p1Bad, p1Good, cleanIssue]));
  assert.equal(reRecorded.kind, "evidence");
});

void test("F4 & F5: pass-1 waiver line survives pass-2 ledger error; --assets '' falls back to defaultAssets", () => {
  // F4: pass 1 emits waiver line, pass 2 throws LedgerAccessError -> lines preserved
  const waiverYaml = parseYaml(
    `preferences:\n  review:\n    authorized_exceptions:\n` +
      `      - {repo: ${REPO}, ref: "${PR_REF}", base: "${B2}", head: "${H3}", approval: "https://example.invalid/w/1", verification: [matrix]}\n`,
  ) as YamlMap;
  const prGap = entry(
    1,
    round("p1", "findings", B2, H3, {
      finding_classes: { "follow-up": 1 },
      unexecuted: ["matrix"],
    }),
  );
  let calls = 0;
  const f4 = landingReviewEvidence(
    evIn(
      [prGap],
      {
        policy: {
          ...evIn([]).policy,
          names: new Set([REPO, "inferred-repo"]),
          trustedNames: new Set([REPO]),
          approvalAssets: waiverYaml,
        },
        linked: undefined,
      },
      {
        landingReview: (classified) => {
          calls++;
          if (calls === 2) throw new LedgerAccessError("EACCES on pass 2");
          return {
            reviews: classified.map((row, idx) => [idx + 1, row] as const),
            head: H3,
            inheritedFindings: [],
            lines: [],
          };
        },
      },
    ),
  );
  assert.equal(f4.kind, "hold");
  assert.equal(f4.stop.recorded, "review-ledger");
  assert.deepEqual(f4.lines, [
    "required verification waiver: same-family-only evidence for matrix; owner waiver https://example.invalid/w/1",
  ]);

  // F5: --assets "" falls back to defaultAssets instead of printing ''
  const vIn: CheckVerificationInput = {
    a: { base: B2, head: H3, ref: PR_REF, assets: "" },
    repoDir: "/tmp/repo",
    repo: REPO,
    ref: PR_REF,
    itemRef: PR_REF,
    checkoutRef: () => PR_REF,
    legacyItemRef: null,
    aliases: new Map(),
    options: OPTIONS,
    approvalAssets: emptyYaml(),
    defaultAssets: "/tmp/default-assets.yaml",
    clearing: false,
    rows: [
      round("g1", "findings", B2, H3, {
        finding_classes: { "follow-up": 1 },
        unexecuted: ["matrix"],
      }),
    ],
    accepted: [],
    head: H3,
    rebaseErrors: new Map(),
    qualifies: () => true,
    authorFor: () => ({ model: "impl-a", role: "implementer" }),
    coversGap: () => false,
  };
  const f5 = checkLandingVerification(vIn);
  assert.equal(f5.kind, "hold");
  const act = f5.stop.action ?? "";
  assert.equal(act.includes('"${EDITOR:-vi}" /tmp/default-assets.yaml'), true);
  assert.equal(act.includes("\"${EDITOR:-vi}\" ''"), false);
});
