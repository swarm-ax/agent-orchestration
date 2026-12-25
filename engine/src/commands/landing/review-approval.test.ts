// Unit tests for B7a P7a: land-check review gate II (exceptions, attestation, receipt, approval).
import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml } from "../../core/yaml.ts";
import type { YamlMap } from "../../core/yaml.ts";
import type { Catalog } from "../../reviewer-selection/entry.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { PyOSError, PyUnicodeError, PyValueError } from "./forge/errors.ts";
import { landingReviewApproval } from "./review-approval.ts";
import type { ApprovalInput, ApprovalPorts } from "./review-approval.ts";
import { statusDigest, validAttestation, validStatus } from "./review-attestation.ts";
import type { AttestationInput, AttestationPorts } from "./review-attestation.ts";
import {
  applicableApprovals,
  reviewExceptionMatches,
  validPolicyRef,
  validWaiver,
} from "./review-exceptions.ts";
import { landingReceipt } from "./review-receipt.ts";
import type { ReceiptInput, ReceiptPorts } from "./review-receipt.ts";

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

test("review exceptions: validPolicyRef, validWaiver, applicableApprovals, reviewExceptionMatches", () => {
  assert.equal(validPolicyRef("PR-7"), true);
  assert.equal(validPolicyRef("org/repo#7"), true);
  assert.equal(validPolicyRef("github.com/org/repo#7"), true);
  assert.equal(validPolicyRef("https://github.com/org/repo/pull/7/files?w=1"), true);
  assert.equal(validPolicyRef("bad ref with spaces"), false);
  assert.throws(() => validPolicyRef("PR-ñ"), Defer);

  assert.equal(validWaiver(BASE_WAIVER), true);
  assert.equal(validWaiver({ ...BASE_WAIVER, verification: ["ci:unit"] }), true);
  assert.equal(validWaiver({ ...BASE_WAIVER, extra: "nope" }), false);
  assert.equal(validWaiver({ ...BASE_WAIVER, base: BASE.toUpperCase() }), false);
  assert.equal(validWaiver({ ...BASE_WAIVER, approval: "not-a-url" }), false);
  assert.equal(validWaiver({ ...BASE_WAIVER, verification: [] }), false);
  // Short-circuit: bad repo returns false before non-ASCII approval defers.
  assert.equal(validWaiver({ ...BASE_WAIVER, repo: "..", approval: "https://example.test/ñ" }), false);
  assert.throws(() => validWaiver({ ...BASE_WAIVER, approval: "https://example.test/ñ" }), Defer);
  assert.throws(() => validWaiver({ ...BASE_WAIVER, verification: ["tést"] }), Defer);

  const wVer = { ...BASE_WAIVER, verification: ["ci:unit"] };
  const wOther = { ...BASE_WAIVER, verification: ["ci:other"] };
  assert.equal(applicableApprovals("not-a-list", undefined), undefined);
  assert.deepEqual(applicableApprovals([BASE_WAIVER, wVer, wOther, "raw"], { waiver: wVer }), [
    BASE_WAIVER,
    wVer,
    "raw",
  ]);

  const aliases = new Map([["old-repo", "repo-x"]]);
  assert.equal(
    reviewExceptionMatches(
      { ...BASE_WAIVER, repo: "old-repo" },
      "repo-x",
      new Set(["PR-7"]),
      aliases,
      BASE,
      HEAD,
    ),
    true,
  );
  assert.equal(
    reviewExceptionMatches(BASE_WAIVER, "repo-x", new Set(["PR-8"]), aliases, BASE, HEAD),
    false,
  );
  assert.equal(
    reviewExceptionMatches(
      BASE_WAIVER,
      "repo-x",
      new Set(["PR-7"]),
      aliases,
      BASE,
      HEAD,
      () => false,
    ),
    false,
  );
});

test("review attestation: reviewer, orchestrator, status v2 digest, error catch, and silent Defer", () => {
  const revAttempt: Row = { select: { event: "select", effective: "prov-b:beta-one@high" } };
  const impAttempt: Row = { select: { event: "select", effective: "prov-a:alpha-one@high" } };
  const ports: AttestationPorts = {
    ledgerAttempt: (_repo, _ref, role) => (role === "reviewer" ? revAttempt : impAttempt),
  };
  const digest = statusDigest({ ...CROSS_ROW, host_id: "h1", checkout_head: OTHER }, null);
  assert.equal(digest, statusDigest(CROSS_ROW, null));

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

  const attInput: AttestationInput = {
    evidence: statusEvidence,
    signal: statusSignal,
    policy: {},
    assets: ASSETS,
    catalog: CATALOG,
    repo: "repo-x",
    review: CROSS_ROW,
    head: HEAD,
    item: { repo: "github.com/org/repo", itemId: "7" },
    sameFamily: null,
  };
  const accepted = validAttestation(attInput, ports);
  assert.ok(accepted !== null);
  assert.equal(accepted.reviewer, revAttempt);
  assert.equal(accepted.implementer, impAttempt);

  // Orchestrator attestation requires Review-attest = orchestrator-with-run-id and matching report.
  const orchEv: Row = {
    signal: "label:reviewed",
    head: HEAD,
    run_id: "rev-run-1",
    provider: "prov-b",
    model: "beta-one",
    posted_by: "orchestrator",
    report: "https://example.test/report-1",
  };
  assert.equal(
    validAttestation({ ...attInput, evidence: orchEv, signal: "label:reviewed", item: null }, ports),
    null,
  );
  assert.ok(
    validAttestation(
      {
        ...attInput,
        evidence: orchEv,
        signal: "label:reviewed",
        item: null,
        policy: { "Review-attest": "orchestrator-with-run-id" },
      },
      ports,
    ) !== null,
  );

  // OSError/ValueError from ledgerAttempt returns null; Defer propagates silently.
  assert.equal(
    validAttestation(attInput, {
      ledgerAttempt: () => {
        throw new PyOSError("boom");
      },
    }),
    null,
  );
  assert.throws(
    () =>
      validAttestation(attInput, {
        ledgerAttempt: () => {
          throw new Defer("unsupported ledger layout");
        },
      }),
    Defer,
  );
});

test("landingReceipt: qualifying review, authorized exception, error messages, and silent Defer", () => {
  const emitted: string[] = [];
  const ports: ReceiptPorts = {
    implementationReceipt: () => AUTHOR,
    scopeRows: () => [],
    emit: (line) => emitted.push(line),
  };
  const baseInput: ReceiptInput = {
    a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
    repo: "repo-x",
    ref: "PR-7",
    aliases: new Map(),
    catalog: CATALOG,
    assets: ASSETS,
    options: BASE_OPTIONS,
    rows: [CROSS_ROW],
    ready: [CROSS_ROW],
    head: HEAD,
    required: true,
    signal: "none",
    available: null,
    approvals: [],
    legacyItem: null,
    legacy: true,
    chain: null,
    explicitCrossFamily: false,
    now: NOW,
  };

  const res = landingReceipt(baseInput, ports);
  assert.deepEqual(res, { author: AUTHOR, review: CROSS_ROW });
  assert.deepEqual(emitted, [
    `review receipt: cross-family alpha -> beta; run rev-run-1; author role implementer; head ${HEAD}`,
  ]);

  // Authorized exception with verification matches a.ref.
  emitted.length = 0;
  const verWaiver: Row = { ...BASE_WAIVER, ref: "raw-ref", verification: ["ci:unit"] };
  const exRes = landingReceipt(
    {
      ...baseInput,
      a: { base: BASE, head: HEAD, ref: "raw-ref", risk: "high" },
      rows: [],
      ready: [],
      approvals: [verWaiver],
    },
    ports,
  );
  assert.deepEqual(exRes, { author: AUTHOR, exception: verWaiver });
  assert.deepEqual(emitted, [
    `review receipt: authorized exception https://example.test/waiver-1; head ${HEAD}`,
  ]);

  // Missing author on required high-risk throws record scope ValueError.
  assert.throws(
    () =>
      landingReceipt(baseInput, {
        ...ports,
        implementationReceipt: () => ({}),
      }),
    (err: unknown) =>
      err instanceof PyValueError &&
      err.message === `record scope --base ${BASE} --ref PR-7 --author P:M@E --author-role ROLE at ${HEAD}`,
  );

  // Silent Defer: nothing emitted if an earlier approval row defers.
  emitted.length = 0;
  assert.throws(
    () =>
      landingReceipt(
        {
          ...baseInput,
          rows: [],
          ready: [],
          approvals: [{ ...BASE_WAIVER, approval: "https://example.test/ñ" }, BASE_WAIVER],
        },
        ports,
      ),
    Defer,
  );
  assert.deepEqual(emitted, []);
});

test("landingReviewApproval: signal holds, implementation-ledger hold, one-call recovery, clearing", () => {
  const emitted: string[] = [];
  const basePorts: ApprovalPorts = {
    loadCatalog: () => CATALOG,
    attestation: {
      ledgerAttempt: (_repo, _ref, role) =>
        role === "reviewer"
          ? { select: { event: "select", effective: "prov-b:beta-one@high" } }
          : { select: { event: "select", effective: "prov-a:alpha-one@high" } },
    },
    receipt: {
      implementationReceipt: () => AUTHOR,
      scopeRows: () => [],
      emit: (line) => emitted.push(line),
    },
    scopeRowsForAttestation: () => [],
  };
  const baseInput: ApprovalInput = {
    a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high", operation: "merge" },
    replay: { base: BASE, head: HEAD, ref: "PR-7", risk: "high", operation: "merge" },
    repoDir: "/repo",
    assetsPath: "/cfg/assets.yaml",
    catalogPath: "/cfg/catalog.yaml",
    clearing: false,
    item: null,
    gateInputs: {},
    policy: {
      parsed: {},
      assets: ASSETS,
      approvalAssets: ASSETS,
      signal: "none",
      attestation: {},
      ref: "PR-7",
      now: NOW,
      aliases: new Map(),
      repo: "repo-x",
      names: new Set(["repo-x"]),
      legacyItem: null,
      options: BASE_OPTIONS,
      required: true,
    },
    evidence: {
      available: null,
      catalog: null,
      rebaseErrors: new Set(),
      rows: [CROSS_ROW],
      head: HEAD,
      ready: [CROSS_ROW],
      chain: null,
    },
    capRecovery: null,
  };

  // Happy path with clearing=true emits nothing.
  const ok = landingReviewApproval({ ...baseInput, clearing: true }, basePorts);
  assert.ok(!("rc" in ok));
  assert.deepEqual(emitted, []);

  // Catalog unreadable -> implementation-ledger hold.
  const ledgerErr = landingReviewApproval(baseInput, {
    ...basePorts,
    loadCatalog: () => {
      throw new PyUnicodeError("bad utf-8");
    },
  });
  assert.ok("rc" in ledgerErr);
  assert.equal(ledgerErr.recorded, "implementation-ledger");

  // One-call missing scope receipt -> review-required hold with recovery command.
  const missingScope = landingReviewApproval(baseInput, {
    ...basePorts,
    receipt: { ...basePorts.receipt, implementationReceipt: () => ({}) },
  });
  assert.ok("rc" in missingScope);
  assert.equal(missingScope.recorded, "review-required");
  assert.ok(missingScope.recovery?.includes("orch.py scope --repo /repo"));
  assert.ok(missingScope.recovery?.includes("orch.py review-round --repo-dir /repo"));

  // Missing attestation for non-status signal -> review-attestation hold.
  const noAtt = landingReviewApproval(
    { ...baseInput, policy: { ...baseInput.policy, signal: "label:reviewed" } },
    basePorts,
  );
  assert.ok("rc" in noAtt);
  assert.equal(noAtt.recorded, "review-attestation");
});
