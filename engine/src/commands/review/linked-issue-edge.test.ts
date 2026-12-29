import assert from "node:assert/strict";
import { test } from "node:test";

import { PyValueError } from "../landing/forge/errors.ts";
import { pyJsonLoads, type PyObject } from "../landing/forge/py-json.ts";
import { derive, type Decoded } from "../shared/identity-sources.ts";
import {
  classifyLiveSource,
  collectLinkedIssueBlockers,
  evaluateLinkedIssueEdge,
  issueFlattenedSpellings,
  parseCanonicalIssueTarget,
  parseIssueWebUrl,
  recheckLinkedIssueEdge,
  type EvaluateDenialReason,
  type IssueLinkSource,
  type LinkedIssueRow,
  type RecheckDenialReason,
} from "./linked-issue-edge.ts";

const REPO = "forge.example/test/checkout";
const OTHER_REPO = "forge.example/other/checkout";
const GITLAB = "gitlab.example/team/sub/checkout";
const GITHUB = "github.com/team/example";
const BASE = "a".repeat(40);
const HEAD = "b".repeat(40);
const ALT = "c".repeat(40);
const MOVED = "d".repeat(40);

const pyRow = (value: object) => pyJsonLoads(JSON.stringify(value)) as PyObject;

function provenRow(
  target: string,
  opts: {
    event: string;
    project?: string;
    base?: string | null;
    head?: string | null;
    digest?: string | null;
    position?: number;
    eligibleReview?: boolean;
    blocking?: boolean;
    route?: string;
    kind?: string;
  },
): LinkedIssueRow {
  const [repo = "", item = ""] = target.split("#");
  const slash = repo.indexOf("/");
  const authority = repo.slice(0, slash);
  const repoPath = repo.slice(slash + 1);
  const proof: Record<string, string> = { fetch: repo };
  if (opts.route !== undefined) proof.route = opts.route;
  const kind = opts.kind ?? (authority === "github.com" ? "pr" : "issue");
  const decoded: Decoded = [kind, repo, item];
  const raw = pyRow({
    repo: opts.project ?? "checkout",
    ref: target,
    ref_identity: { version: 1, kind, authority, repo_path: repoPath, item_id: item, proof },
  });
  return {
    row: derive(raw, () => decoded, {
      position: opts.position ?? 0,
      digest: opts.digest ?? undefined,
    }),
    event: opts.event,
    base: opts.base === undefined ? BASE : opts.base,
    head: opts.head === undefined ? HEAD : opts.head,
    digest: opts.digest === undefined ? "d-row" : opts.digest,
    position: opts.position ?? 0,
    rawRef: target,
    eligibleReview: opts.eligibleReview ?? opts.event === "review-round",
    blocking: opts.blocking ?? false,
  };
}

function legacyRow(
  storedRef: string,
  opts: {
    event: string;
    project?: string;
    base?: string | null;
    head?: string | null;
    digest?: string | null;
    eligibleReview?: boolean;
    blocking?: boolean;
  },
): LinkedIssueRow {
  const raw = pyRow({ repo: opts.project ?? "checkout", ref: storedRef });
  return {
    row: derive(raw, () => undefined, { position: 0, digest: opts.digest ?? undefined }),
    event: opts.event,
    base: opts.base === undefined ? BASE : opts.base,
    head: opts.head === undefined ? HEAD : opts.head,
    digest: opts.digest === undefined ? "d-leg" : opts.digest,
    position: 0,
    rawRef: storedRef,
    eligibleReview: opts.eligibleReview ?? opts.event === "review-round",
    blocking: opts.blocking ?? false,
  };
}

void test("classifyLiveSource partitions live, missing, and stale sources exhaustively", () => {
  const sources: readonly IssueLinkSource[] = [
    classifyLiveSource("adapter"),
    classifyLiveSource("github"),
    classifyLiveSource(null),
    classifyLiveSource(undefined),
    classifyLiveSource("forge_state"),
    classifyLiveSource(""),
  ];
  const labels = sources.map((src) => {
    switch (src.kind) {
      case "live":
        return `live:${src.source}`;
      case "missing":
        return "missing";
      case "stale":
        return `stale:${src.raw}`;
      default: {
        const exhaustive: never = src;
        return String(exhaustive);
      }
    }
  });
  assert.deepEqual(labels, [
    "live:adapter",
    "live:github",
    "missing",
    "missing",
    "stale:forge_state",
    "stale:",
  ]);
});

void test("parseCanonicalIssueTarget and parseIssueWebUrl enforce exact normalization", () => {
  assert.deepEqual(parseCanonicalIssueTarget("GITHUB.COM:443/Team/Repo#17"), {
    authority: "github.com:443",
    path: "Team/Repo",
    item: "17",
    normalized: "github.com:443/Team/Repo#17",
    policyRepo: "github.com/team/repo",
    policyItem: "17",
  });
  assert.deepEqual(parseCanonicalIssueTarget("forge.example:443/Team/Repo#17"), {
    authority: "forge.example:443",
    path: "Team/Repo",
    item: "17",
    normalized: "forge.example:443/Team/Repo#17",
    policyRepo: "forge.example/Team/Repo",
    policyItem: "17",
  });
  for (const bad of [
    "",
    "  forge.example/a/b#1",
    "forge.example/a/b#01",
    "forge.example/a/b.git#1",
    "forge.example/a/../b#1",
    "https://forge.example/a/b/issues/1",
    "user@forge.example/a/b#1",
    "myhost/a/b#1",
    "forge.example:0443/a/b#1",
    "forge.example:65536/a/b#1",
  ]) {
    assert.equal(parseCanonicalIssueTarget(bad), undefined, bad);
  }
  assert.deepEqual(
    parseIssueWebUrl("HTTPS://github.com:443/Team/Repo.git/ISSUES/17/files?x=1#top"),
    { authority: "github.com", path: "team/repo", route: "issues", item: "17" },
  );
  assert.equal(parseIssueWebUrl("https://forge.example/a/b/pull/1/issues/17"), undefined);
  assert.equal(parseIssueWebUrl("https://forge.example/a/b/issues/017"), undefined);
  assert.equal(
    issueFlattenedSpellings("github.com", "team/example", "17").has(
      "https:-github.com-team-example-issues-17",
    ),
    true,
  );
  assert.equal(
    issueFlattenedSpellings(
      "forge.example",
      "very-long-organization-name/very-long-repository-name",
      "17",
    ).size,
    0,
  );
});

void test("evaluateLinkedIssueEdge grants valid live link and covers every exhaustive denial reason", () => {
  const issue = `${REPO}#17`;
  const impl = provenRow(issue, { event: "implementation", digest: "d-impl" });
  const rev = provenRow(issue, { event: "review-round", digest: "d-rev" });
  const baseInput = {
    prTarget: `${REPO}#41`,
    prProject: "checkout",
    verifiedBase: BASE,
    verifiedHead: HEAD,
    liveLinks: [issue],
    liveSource: classifyLiveSource("adapter"),
    rows: [impl, rev],
  };
  const granted = evaluateLinkedIssueEdge(baseInput);
  assert.equal(granted.granted, true);
  assert.equal(granted.reasonCode, null);
  assert.equal(granted.edge.issueTarget, issue);
  assert.equal(granted.edge.implementationDigest, "d-impl");
  assert.equal(granted.edge.reviewDigest, "d-rev");
  assert.equal(granted.globalAlias, false);
  assert.equal(granted.movesCapSpend, false);

  const blocker = provenRow(issue, {
    event: "review-round",
    head: ALT,
    digest: "d-blk",
    blocking: true,
    eligibleReview: false,
  });
  const denials: readonly (readonly [EvaluateDenialReason, Partial<typeof baseInput>])[] = [
    ["invalid_pr_target", { prTarget: "bad" }],
    ["missing_project", { prProject: "   " }],
    ["invalid_range", { verifiedHead: BASE }],
    ["not_live", { liveSource: classifyLiveSource("forge_state") }],
    ["malformed_link", { liveLinks: [issue, "not-a-target"], rows: [blocker] }],
    ["missing_link", { liveLinks: [] }],
    ["multiple_links", { liveLinks: [issue, `${REPO}#18`], rows: [impl, rev, blocker] }],
    ["self_link", { liveLinks: [`${REPO}#41`] }],
    ["repo_mismatch", { liveLinks: [`${OTHER_REPO}#17`] }],
    ["possible_blocker", { rows: [impl, rev, blocker] }],
    ["missing_implementation", { rows: [rev] }],
    [
      "ambiguous_implementation",
      { rows: [impl, provenRow(issue, { event: "implementation", digest: "d-impl-2" }), rev] },
    ],
    ["missing_review", { rows: [impl] }],
    [
      "ambiguous_review",
      { rows: [impl, rev, provenRow(issue, { event: "review-round", digest: "d-rev-2" })] },
    ],
  ];
  for (const [expected, override] of denials) {
    const res = evaluateLinkedIssueEdge({ ...baseInput, ...override });
    assert.equal(res.granted, false, expected);
    assert.equal(res.reasonCode, expected, expected);
  }
});

void test("recheckLinkedIssueEdge fails closed on every drift and preserves blockers", () => {
  const issue = `${REPO}#17`;
  const other = `${REPO}#18`;
  const impl = provenRow(issue, { event: "implementation", digest: "d-impl" });
  const rev = provenRow(issue, { event: "review-round", digest: "d-rev" });
  const blocker = provenRow(issue, {
    event: "review-round",
    head: ALT,
    digest: "d-blk",
    blocking: true,
    eligibleReview: false,
  });
  const initial = evaluateLinkedIssueEdge({
    prTarget: `${REPO}#41`,
    prProject: "checkout",
    verifiedBase: BASE,
    verifiedHead: HEAD,
    liveLinks: [issue],
    liveSource: classifyLiveSource("adapter"),
    rows: [impl, rev],
  });
  assert.equal(initial.granted, true);
  const recheckDrifts: readonly (readonly [
    RecheckDenialReason,
    Partial<Parameters<typeof recheckLinkedIssueEdge>[0]>,
  ])[] = [
    ["not_live", { executionSource: classifyLiveSource(null) }],
    ["target_drift", { executionTarget: `${REPO}#42` }],
    ["target_drift", { executionTarget: null }],
    ["range_drift", { executionHead: MOVED }],
    ["malformed_link", { executionLiveLinks: ["not-a-target"] }],
    ["link_removed", { executionLiveLinks: [] }],
    ["multiple_links", { executionLiveLinks: [issue, other] }],
    ["link_changed", { executionLiveLinks: [other] }],
    ["possible_blocker", { rows: [impl, rev, blocker] }],
  ];
  for (const [expected, override] of recheckDrifts) {
    const res = recheckLinkedIssueEdge({
      initial,
      executionTarget: `${REPO}#41`,
      executionBase: BASE,
      executionHead: HEAD,
      executionLiveLinks: [issue],
      executionSource: classifyLiveSource("adapter"),
      rows: [impl, rev, blocker],
      ...override,
    });
    assert.equal(res.granted, false, expected);
    assert.equal(res.reasonCode, expected, expected);
    assert.deepEqual(res.possibleBlockers, ["d-blk"], expected);
  }
});

void test("legacy flattened URLs, alias resolution, blocker collection, and invalid reader", () => {
  const flat = "https:-github.com-Team-Example-issues-17";
  const aliases = new Map([["old-name", "checkout"]]);
  const impl = legacyRow(flat, { event: "implementation", project: "old-name", digest: "d-i" });
  const rev = legacyRow(flat, { event: "review-round", project: "old-name", digest: "d-r" });
  const granted = evaluateLinkedIssueEdge({
    prTarget: `${GITHUB}#41`,
    prProject: "old-name",
    verifiedBase: BASE,
    verifiedHead: HEAD,
    liveLinks: [`${GITHUB}#17`],
    liveSource: classifyLiveSource("github"),
    rows: [impl, rev],
    aliases,
  });
  assert.equal(granted.granted, true);

  const parsed = parseCanonicalIssueTarget(`${GITLAB}#17`);
  assert.ok(parsed !== undefined);
  const blk = legacyRow("https:-gitlab.example-team-sub-checkout-issues-17", {
    event: "review-round",
    digest: null,
    blocking: true,
    eligibleReview: false,
  });
  assert.deepEqual(collectLinkedIssueBlockers([blk], [parsed], "checkout"), ["idx:0"]);

  assert.throws(
    () =>
      evaluateLinkedIssueEdge({
        prTarget: `${REPO}#41`,
        prProject: "checkout",
        verifiedBase: BASE,
        verifiedHead: HEAD,
        liveLinks: [],
        liveSource: classifyLiveSource("adapter"),
        rows: [],
        reader: "bad\nreader",
      }),
    PyValueError,
  );
});

void test("sparse liveLinks arrays reject missing holes as malformed_link on both evaluate and recheck", () => {
  const sparse: string[] = [];
  sparse[0] = `${GITHUB}#17`;
  sparse.length = 2;
  const ev = evaluateLinkedIssueEdge({
    prTarget: `${GITHUB}#41`,
    prProject: "checkout",
    verifiedBase: BASE,
    verifiedHead: HEAD,
    liveLinks: sparse,
    liveSource: classifyLiveSource("github"),
    rows: [],
  });
  assert.equal(ev.granted, false);
  assert.equal(ev.reasonCode, "malformed_link");

  const valid = evaluateLinkedIssueEdge({
    prTarget: `${GITHUB}#41`,
    prProject: "checkout",
    verifiedBase: BASE,
    verifiedHead: HEAD,
    liveLinks: [`${GITHUB}#17`],
    liveSource: classifyLiveSource("github"),
    rows: [
      legacyRow("https:-github.com-Team-Example-issues-17", {
        event: "implementation",
        project: "checkout",
        digest: "d-i",
      }),
      legacyRow("https:-github.com-Team-Example-issues-17", {
        event: "review-round",
        project: "checkout",
        digest: "d-r",
      }),
    ],
  });
  assert.equal(valid.granted, true);
  const rc = recheckLinkedIssueEdge({
    initial: valid,
    executionTarget: `${GITHUB}#41`,
    executionBase: BASE,
    executionHead: HEAD,
    executionLiveLinks: sparse,
    executionSource: classifyLiveSource("github"),
    rows: [],
  });
  assert.equal(rc.granted, false);
  assert.equal(rc.reasonCode, "malformed_link");
});
