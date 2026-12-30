// Unit tests for B7a P7a: land-check review gate II (exceptions, attestation, receipt, approval).
import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import type { Catalog } from "../../reviewer-selection/entry.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { LandingInvariant, PyOSError, PyUnicodeError, PyValueError } from "./forge/errors.ts";
import {
  landingReceipt,
  landingReviewApproval,
  type ApprovalInput,
  type ApprovalPorts,
  type ApprovalPolicy,
  type ReceiptPorts,
  type ReviewEvidence,
} from "./review-approval.ts";
import {
  reviewEffective,
  statusDigest,
  validAttestation,
  validStatus,
  type AttestPorts,
} from "./review-attestation.ts";
import {
  applicableApprovals,
  reviewExceptionMatches,
  validPolicyRef,
  validWaiver,
  yamlToPlain,
} from "./review-exceptions.ts";

const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const OTHER = "c".repeat(40);
const NOW = { ms: Date.UTC(2026, 11, 24, 12, 0), offsetMinutes: 0 };

const CATALOG = parseYaml(`
models:
  - id: alpha-one
    family: alpha
    provider: prov-a
    rating: 60
    scores: { high: 60 }
  - id: alpha-two
    family: alpha
    provider: prov-a
    rating: 55
    scores: { high: 55 }
  - id: beta-one
    family: beta
    provider: prov-b
    rating: 62
    scores: { high: 62 }
  - id: orphan-one
    provider: prov-c
    rating: 50
    scores: { high: 50 }
`) as Catalog;

const ASSETS = parseYaml(`
providers:
  - id: prov-a
    models: [alpha-one, alpha-two]
  - id: prov-b
    models: [beta-one]
`) as YamlMap;

const AUTHOR: Row = {
  event: "implementation",
  repo: "repo-x",
  ref: "PR-7",
  base: BASE,
  head: HEAD,
  role: "implementer",
  provider: "prov-a",
  model: "alpha-one",
  effort: "high",
  family: "alpha",
};

const CROSS_ROW: Row = {
  event: "review-round",
  repo: "repo-x",
  ref: "PR-7",
  base: BASE,
  head: HEAD,
  dirty: false,
  role: "reviewer",
  provider: "prov-b",
  model: "beta-one",
  effort: "high",
  family: "beta",
  implementer: "alpha-one",
  author_family: "alpha",
  relation: "cross-family",
  run_id: "rev-run-1",
  result: "clean",
  evidence: ["https://example.test/rev-1"],
  report: "https://example.test/report-1",
};

const BASE_WAIVER: Row = {
  repo: "repo-x",
  ref: "PR-7",
  base: BASE,
  head: HEAD,
  approval: "https://example.test/waiver-1",
};

const BASE_OPTIONS: Row = {
  cross_family_high_risk: true,
  scoped_cross_family_requirement: null,
  allow_authorized_exception: true,
  max_rounds: 3,
  round_counting: "patch",
};

function makePolicy(extra: Partial<ApprovalPolicy> = {}): ApprovalPolicy {
  return {
    parsed: {},
    assets: ASSETS,
    approvalAssets: ASSETS,
    signal: "none",
    attestation: {},
    ref: "PR-7",
    now: NOW,
    aliases: new Map(),
    repo: "repo-x",
    options: BASE_OPTIONS,
    required: true,
    legacyItem: null,
    ...extra,
  };
}

function makeEvidence(extra: Partial<ReviewEvidence> = {}): ReviewEvidence {
  return {
    available: null,
    catalog: null,
    rebaseErrors: new Set(),
    rows: [CROSS_ROW],
    head: HEAD,
    ready: [CROSS_ROW],
    chain: null,
    ...extra,
  };
}

void test("review exceptions: validPolicyRef, validWaiver, applicableApprovals, reviewExceptionMatches", () => {
  assert.equal(validPolicyRef("PR-7"), true);
  assert.equal(validPolicyRef("org/repo#7"), true);
  assert.equal(validPolicyRef("github.com/org/repo#7"), true);
  assert.equal(validPolicyRef("https://github.com/org/repo/pull/7/files?w=1"), true);
  assert.equal(validPolicyRef("bad ref with spaces"), false);
  assert.equal(validPolicyRef("PR-ñ"), false);
  assert.equal(validPolicyRef("https://github.com/İ/repo/pull/7/fıles"), true);
  assert.equal(validPolicyRef("İ/repo#7"), false);

  assert.equal(validWaiver(BASE_WAIVER), true);
  assert.equal(validWaiver({ ...BASE_WAIVER, verification: ["ci:unit"] }), true);
  assert.equal(validWaiver({ ...BASE_WAIVER, extra: "nope" }), false);
  assert.equal(validWaiver({ ...BASE_WAIVER, base: BASE.toUpperCase() }), false);
  assert.equal(validWaiver({ ...BASE_WAIVER, approval: "not-a-url" }), false);
  assert.equal(validWaiver({ ...BASE_WAIVER, verification: [] }), false);
  assert.equal(
    validWaiver({ ...BASE_WAIVER, repo: "..", approval: "https://example.test/ñ" }),
    false,
  );
  assert.equal(validWaiver({ ...BASE_WAIVER, approval: "https://example.test/ñ" }), true);
  assert.equal(validWaiver({ ...BASE_WAIVER, approval: "https://example.test/ñ\u0085" }), false);
  assert.equal(validWaiver({ ...BASE_WAIVER, verification: ["tést"] }), true);
  for (const verification of [["tést", "tést"], ["tést,"], ["tést\u200b"], ["a\u00a0b"]])
    assert.equal(validWaiver({ ...BASE_WAIVER, verification }), false);
  assert.throws(() => yamlToPlain(Number.NaN), LandingInvariant);
  const protoYaml = parseYaml(
    `repo: repo-x\nref: PR-7\nbase: "${BASE}"\nhead: "${HEAD}"\napproval: https://example.test/w\n__proto__: typo\n`,
  );
  assert.equal(validWaiver(yamlToPlain(protoYaml)), false);
  assert.deepEqual(yamlToPlain(parseYaml("nested:\n  __proto__: typo\n")), {
    nested: { ["__proto__"]: "typo" },
  });

  const wVer = { ...BASE_WAIVER, verification: ["ci:unit"] };
  const wOther = { ...BASE_WAIVER, verification: ["ci:other"] };
  assert.equal(applicableApprovals("not-a-list", undefined), undefined);
  assert.deepEqual(applicableApprovals([BASE_WAIVER, wVer, wOther, "raw"], { waiver: wVer }), [
    BASE_WAIVER,
    wVer,
    "raw",
  ]);

  const ctx = { repo: "repo-x", aliases: new Map([["old-repo", "repo-x"]]) };
  assert.equal(
    reviewExceptionMatches({ ...BASE_WAIVER, repo: "old-repo" }, [
      ctx,
      new Set(["PR-7"]),
      BASE,
      HEAD,
    ]),
    true,
  );
  assert.equal(reviewExceptionMatches(BASE_WAIVER, [ctx, new Set(["PR-8"]), BASE, HEAD]), false);
  let shadowCalled = false;
  assert.equal(
    reviewExceptionMatches(BASE_WAIVER, [ctx, new Set(["PR-7"]), BASE, HEAD], () => {
      shadowCalled = true;
      return false;
    }),
    false,
  );
  assert.equal(shadowCalled, true);
});

void test("review attestation: reviewer, orchestrator, status v2 digest, error catch, and silent Defer", () => {
  const revAttempt: Row = {
    select: { event: "select", effective: "prov-b:beta-one@high" },
    complete: { event: "complete", effective: "prov-b:beta-one@high" },
  };
  const impAttempt: Row = { select: { event: "select", effective: "prov-a:alpha-one@high" } };
  assert.ok(reviewEffective(revAttempt, CATALOG) !== null);
  assert.equal(reviewEffective({}, CATALOG), null);

  const ports: AttestPorts = {
    ledgerAttempt: (_repo, _ref, role) => (role === "reviewer" ? revAttempt : impAttempt),
  };
  const digest = statusDigest({ ...CROSS_ROW, host_id: "h1", checkout_head: OTHER }, null);
  assert.equal(digest, statusDigest(CROSS_ROW, null));
  const protoReview = JSON.parse(
    `${JSON.stringify(CROSS_ROW).slice(0, -1)},"__proto__":"typo"}`,
  ) as Row;
  assert.notEqual(statusDigest(protoReview, null), digest);

  const statusSignal = "status:review/cross-family/7";
  const statusEvidence: Row = {
    signal: statusSignal,
    target: "github.com/org/repo#7",
    head: HEAD,
    run_id: "rev-run-1",
    provider: "prov-b",
    model: "beta-one",
    posted_by: "reviewer",
    author_run_id: "rev-run-1",
    statuses: [
      {
        context: "review/cross-family/7",
        head: HEAD,
        state: "success",
        producer: "reviewer",
        run_id: "rev-run-1",
        description: `v2 review=${digest}`,
      },
    ],
  };
  assert.equal(validStatus(statusEvidence, CROSS_ROW, HEAD, null), true);
  assert.equal(
    validStatus({ ...statusEvidence, statuses: [{ context: 123 }] }, CROSS_ROW, HEAD, null),
    false,
  );

  const pol = { signal: statusSignal, parsed: {}, assets: ASSETS, repo: "repo-x" };
  const item = { repo: "github.com/org/repo", itemId: "7" };
  const accepted = validAttestation(
    [statusEvidence, CROSS_ROW, HEAD, null, item],
    pol,
    CATALOG,
    ports,
  );
  assert.ok(accepted !== null);
  assert.equal(accepted.reviewer, revAttempt);
  assert.equal(accepted.implementer, impAttempt);

  const orchEv: Row = {
    signal: "label:reviewed",
    head: HEAD,
    run_id: "rev-run-1",
    provider: "prov-b",
    model: "beta-one",
    posted_by: "orchestrator",
    report: "https://example.test/report-1",
  };
  const lblPol = { ...pol, signal: "label:reviewed" };
  assert.equal(
    validAttestation([orchEv, CROSS_ROW, HEAD, null, null], lblPol, CATALOG, ports),
    null,
  );
  assert.ok(
    validAttestation(
      [orchEv, CROSS_ROW, HEAD, null, null],
      { ...lblPol, parsed: { "Review-attest": "orchestrator-with-run-id" } },
      CATALOG,
      ports,
    ) !== null,
  );
  assert.equal(
    validAttestation([statusEvidence, CROSS_ROW, HEAD, null, item], pol, CATALOG, {
      ledgerAttempt: () => {
        throw new PyOSError("boom");
      },
    }),
    null,
  );
  assert.throws(
    () =>
      validAttestation([statusEvidence, CROSS_ROW, HEAD, null, item], pol, CATALOG, {
        ledgerAttempt: () => {
          throw new Defer("unsupported ledger layout");
        },
      }),
    Defer,
  );
  assert.equal(
    validAttestation(
      [{ ...orchEv, head: "é" }, CROSS_ROW, HEAD, null, null],
      lblPol,
      CATALOG,
      ports,
    ),
    null,
  );
});

void test("landingReceipt: qualifying review, authorized exception, error messages, and Unicode", () => {
  const emitted: string[] = [];
  const ports: ReceiptPorts = {
    implementationReceipt: () => AUTHOR,
    scopeRows: () => [],
    emit: (line) => emitted.push(line),
  };
  const a: Row = { base: BASE, head: HEAD, ref: "PR-7", risk: "high" };
  const pol = makePolicy();
  const ev = makeEvidence();

  const res = landingReceipt([a, pol, ev, CATALOG, []], ports);
  assert.deepEqual(res, { author: AUTHOR, review: CROSS_ROW });
  assert.deepEqual(emitted, [
    `review receipt: cross-family alpha -> beta; run rev-run-1; author role implementer; head ${HEAD}`,
  ]);

  emitted.length = 0;
  const verWaiver: Row = { ...BASE_WAIVER, ref: "raw-ref", verification: ["ci:unit"] };
  const exRes = landingReceipt(
    [{ ...a, ref: "raw-ref" }, pol, makeEvidence({ rows: [], ready: [] }), CATALOG, [verWaiver]],
    ports,
  );
  assert.deepEqual(exRes, { author: AUTHOR, exception: verWaiver });
  assert.deepEqual(emitted, [
    `review receipt: authorized exception https://example.test/waiver-1; head ${HEAD}`,
  ]);

  assert.throws(
    () =>
      landingReceipt([a, pol, ev, CATALOG, []], { ...ports, implementationReceipt: () => ({}) }),
    (err: unknown) =>
      err instanceof PyValueError &&
      err.message ===
        `record scope --base ${BASE} --ref PR-7 --author P:M@E --author-role ROLE at ${HEAD}`,
  );

  emitted.length = 0;
  const unicode = { ...BASE_WAIVER, approval: "https://example.test/ñ" };
  const empty = makeEvidence({ rows: [], ready: [] });
  const granted = landingReceipt([a, pol, empty, CATALOG, [unicode, BASE_WAIVER]], ports);
  assert.deepEqual(granted, { author: AUTHOR, exception: unicode });
  assert.equal(emitted.length, 1);
  assert.throws(
    () => landingReceipt([{ ...a, base: "é" }, pol, empty, CATALOG, [unicode]], ports),
    PyValueError,
  );
  assert.equal(emitted.length, 1);
});

void test("landingReviewApproval: signal holds, implementation-ledger hold, one-call recovery, clearing", () => {
  const emitted: string[] = [];
  const basePorts: ApprovalPorts = {
    loadCatalog: () => CATALOG,
    ledgerAttempt: (_repo, _ref, role) =>
      role === "reviewer"
        ? { select: { event: "select", effective: "prov-b:beta-one@high" } }
        : { select: { event: "select", effective: "prov-a:alpha-one@high" } },
    implementationReceipt: () => AUTHOR,
    scopeRows: () => [],
    emit: (line) => emitted.push(line),
  };
  const baseInput: ApprovalInput = {
    a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high", operation: "merge" },
    replay: { base: BASE, head: HEAD, ref: "PR-7", risk: "high", operation: "merge" },
    repoDir: "/repo",
    clearing: false,
    item: null,
    gateInputs: {},
    policy: makePolicy(),
    evidence: makeEvidence(),
    capRecovery: null,
  };

  const ok = landingReviewApproval({ ...baseInput, clearing: true }, basePorts);
  assert.ok(!("rc" in ok));
  assert.deepEqual(emitted, []);

  const ledgerErr = landingReviewApproval(baseInput, {
    ...basePorts,
    loadCatalog: () => {
      throw new PyUnicodeError("bad utf-8");
    },
  });
  assert.ok("rc" in ledgerErr);
  assert.equal(ledgerErr.reason, "implementation-ledger");

  const missingScope = landingReviewApproval(baseInput, {
    ...basePorts,
    implementationReceipt: () => ({}),
  });
  assert.ok("rc" in missingScope);
  assert.equal(missingScope.reason, "review-required");
  assert.equal(missingScope.recovery?.includes("orch.py scope --repo /repo"), true);
  assert.equal(missingScope.recovery.includes("orch.py review-round --repo-dir /repo"), true);

  const noAtt = landingReviewApproval(
    { ...baseInput, policy: makePolicy({ signal: "label:reviewed" }) },
    basePorts,
  );
  assert.ok("rc" in noAtt);
  assert.equal(noAtt.reason, "review-attestation");
});
