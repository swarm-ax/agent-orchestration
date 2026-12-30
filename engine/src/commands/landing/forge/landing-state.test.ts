// The landing state and merge queue reads (cases.md F5.1, F5.7-F5.14, Q14), and the follow-ups of
// #1567's review for the closing reference reads: a repeated NaN cursor, a page of 150 000
// references, and a policy blob id Python's ASCII encoding rejects.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome, ExecRequest } from "../../../core/git-exec.ts";
import {
  GITHUB_QUEUE_QUERY,
  githubClosingIssues,
  githubLandingState,
  githubQueue,
  GraphQLRejection,
  policyBlobDigest,
  pyJsonLoads,
  PyValueError,
  queueRecovery,
  statusSnapshot,
  validPolicyBlobOid,
} from "./entry.ts";
import type { GhContext, LandingStateOptions, PyJson, PyObject } from "./entry.ts";
import { LandingInvariant } from "./errors.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const TARGET = "github.com/o/r#7";
const encoder = new TextEncoder();
const py = (value: unknown): PyJson =>
  pyJsonLoads(JSON.stringify(value).replaceAll('"<NaN>"', "NaN"));
const reply = (data: unknown): ExecOutcome => ({
  kind: "exit",
  status: 0,
  stdout: encoder.encode(JSON.stringify({ data }).replaceAll('"<NaN>"', "NaN")),
  stderr: new Uint8Array(),
});
const failed = (status = 1): ExecOutcome => ({
  kind: "exit",
  status,
  stdout: new Uint8Array(),
  stderr: encoder.encode("gh: Not Found (HTTP 404)\n"),
});

/** A context whose `Exec` pops scripted outcomes and records each request. */
function context(outcomes: ExecOutcome[], now = 0) {
  const seen: ExecRequest[] = [];
  const exec: Exec = (request) => {
    seen.push(request);
    const outcome = outcomes.shift();
    assert.ok(outcome, "unexpected gh run");
    return outcome;
  };
  const ctx: GhContext = {
    exec,
    clock: { monotonic: () => now },
    probe: () => "runs",
    plain: () => true,
    cwd: "/repo",
    env: { PATH: "/bin" },
  };
  return { ctx, seen };
}

const thrown = (action: () => unknown): unknown => {
  try {
    action();
  } catch (error) {
    return error;
  }
  return assert.fail("expected a throw");
};
const raises = (action: () => unknown, kind: new (...args: never[]) => Error, message?: string) => {
  const error = thrown(action);
  assert.ok(error instanceof kind, String(error));
  if (message !== undefined) assert.equal(error.message, message);
};

const ref = (nameWithOwner: unknown, number: unknown) => ({
  number,
  repository: { nameWithOwner },
});
const links = (nodes: unknown[], hasNextPage: unknown = false, endCursor: unknown = null) => ({
  nodes,
  pageInfo: { hasNextPage, endCursor },
});
const removal = (id: unknown) => ({ __typename: "RemovedFromMergeQueueEvent", id, reason: "CI" });
/** A landing state page: an open PR at HEAD on main with no events. */
const page = (fields: Record<string, unknown> = {}) =>
  reply({
    repository: {
      pullRequest: {
        headRefOid: HEAD,
        baseRefName: "main",
        merged: false,
        closed: false,
        mergeQueueEntry: null,
        timelineItems: { nodes: [] },
        closingIssuesReferences: links([]),
        ...fields,
      },
    },
  });
const state = (outcomes: ExecOutcome[], options: LandingStateOptions = {}) => {
  const { ctx, seen } = context(outcomes);
  return { result: githubLandingState(ctx, TARGET, options), seen };
};
const variables = (request: ExecRequest | undefined) => request?.args.slice(6) ?? [];

void test("github_landing_state reads the range and its status on every page (F5.1, F5.7, F5.8)", () => {
  const read = state([
    page({ closingIssuesReferences: links([ref("o/r", 9), ref("a/b", 3), ref("o/r", 9)]) }),
  ]);
  assert.deepEqual(read.result, [HEAD, "main", "open", ["github.com/a/b#3", "github.com/o/r#9"]]);
  assert.deepEqual(variables(read.seen[0]), ["-f", "owner=o", "-f", "name=r", "-F", "number=7"]);
  const query = read.seen[0]?.args[5] ?? "";
  assert.ok(query.includes("headRefOid baseRefName merged closed mergeQueueEntry { id }"));
  assert.ok(query.includes("BASE_REF_CHANGED_EVENT, HEAD_REF_FORCE_PUSHED_EVENT"));
  const rows: [Record<string, unknown>, string][] = [
    [{ merged: true, mergeQueueEntry: { id: "E" }, closed: true }, "merged"],
    [{ mergeQueueEntry: { id: "E" }, closed: true }, "queued"],
    [{ mergeQueueEntry: {}, merged: 0 }, "open"],
  ];
  for (const [fields, status] of rows) assert.equal(state([page(fields)]).result[2], status);
  assert.deepEqual(state([page({ closed: 1, timelineItems: null })]).result, [
    HEAD,
    "main",
    "closed",
    [],
  ]);
  const sha256 = "f".repeat(64);
  assert.equal(state([page({ headRefOid: sha256 })]).result[0], sha256);
  assert.deepEqual(state([page({ baseRefName: ["x"] })]).result.slice(1, 3), [py(["x"]), "open"]);
  // The first page is the range itself: Python's tuple `!=` finds its dict base identical.
  assert.deepEqual(state([page({ baseRefName: { x: 1 } })]).result[1], py({ x: 1 }));
  const invalid = "GitHub supplied an invalid pull request head or target";
  for (const head of [HEAD.toUpperCase(), HEAD.slice(1), `${HEAD}0`, "g".repeat(40), ""])
    raises(() => state([page({ headRefOid: head })]), PyValueError, invalid);
  for (const base of ["", null, 0, []])
    raises(() => state([page({ baseRefName: base })]), PyValueError, invalid);
  const access = "check GitHub access to PR status and closing references";
  for (const fields of [
    { headRefOid: 5 },
    { headRefOid: null },
    { merged: undefined },
    { baseRefName: undefined },
  ])
    raises(() => state([page(fields)]), PyValueError, access);
  for (const outcome of [
    failed(),
    reply(null),
    reply({ repository: [] }),
    { kind: "timeout" } as const,
  ])
    raises(() => state([outcome], { timeout: 5 }), PyValueError, access);
  const rejected = context([
    {
      kind: "exit",
      status: 0,
      stdout: encoder.encode('{"errors":[{"message":"x"}]}'),
      stderr: new Uint8Array(),
    },
  ]);
  raises(
    () => githubLandingState(rejected.ctx, TARGET),
    GraphQLRejection,
    "check GitHub GraphQL access and rerun land-check",
  );
  for (const target of [
    "o/r#7",
    "github.com/o/r#0",
    "github.com/o/r/x#7",
    "h_x/o/r#1",
    `${TARGET}\n`,
  ])
    raises(
      () => githubLandingState(context([]).ctx, target),
      PyValueError,
      "pass a GitHub target as HOST/OWNER/REPO#NUMBER",
    );
});

void test("github_landing_state pages closing references at one range (F5.9, F5.10)", () => {
  const read = state([
    page({ closingIssuesReferences: links([ref("o/r", 2)], true, "c1") }),
    page({ closingIssuesReferences: links([ref("o/r", 1), ref("o/r", 2)], true, "c2") }),
    page({ closingIssuesReferences: links([ref("o/r", 10)]) }),
  ]);
  assert.deepEqual(read.result, [
    HEAD,
    "main",
    "open",
    ["github.com/o/r#1", "github.com/o/r#10", "github.com/o/r#2"],
  ]);
  assert.deepEqual(variables(read.seen[1]).slice(-2), ["-f", "cursor=c1"]);
  assert.deepEqual(variables(read.seen[2]).slice(-2), ["-f", "cursor=c2"]);
  const more = links([], true, "c1");
  for (const fields of [
    { headRefOid: "f".repeat(40) },
    { baseRefName: "dev" },
    { mergeQueueEntry: { id: "E" } },
  ])
    raises(
      () => state([page({ closingIssuesReferences: more }), page(fields)]),
      PyValueError,
      "PR range changed while reading linked issues",
    );
  // A closed PR ends the read before the range is compared; NaN equals itself in the tuple.
  assert.deepEqual(
    state([page({ closingIssuesReferences: more }), page({ closed: true, baseRefName: "dev" })])
      .result,
    [HEAD, "dev", "closed", []],
  );
  const nan = state([
    page({ baseRefName: "<NaN>", closingIssuesReferences: more }),
    page({ baseRefName: "<NaN>" }),
  ]);
  assert.deepEqual(nan.result.slice(2), ["open", []]);
  for (const timeline of [{ nodes: "x" }, { nodes: null }, { nodes: { a: 1 } }])
    raises(
      () => state([page({ timelineItems: timeline })]),
      PyValueError,
      "GitHub returned invalid timelineItems",
    );
  raises(
    () => state([page({ timelineItems: {} })]),
    PyValueError,
    "check GitHub access to PR status and closing references",
  );
  const incomplete = "GitHub returned incomplete closing reference pagination";
  for (const references of [
    null,
    "x",
    { nodes: [] },
    { nodes: [], pageInfo: { hasNextPage: "no" } },
  ])
    raises(() => state([page({ closingIssuesReferences: references })]), PyValueError, incomplete);
  const invalid = "GitHub returned an invalid closing reference cursor";
  for (const cursor of [null, "", 0])
    raises(
      () => state([page({ closingIssuesReferences: links([], true, cursor) })]),
      PyValueError,
      invalid,
    );
  for (const cursor of ["c1", "<NaN>"]) {
    const again = page({ closingIssuesReferences: links([], true, cursor) });
    raises(() => state([again, again]), PyValueError, invalid);
  }
  raises(
    () => state([page({ closingIssuesReferences: links([], true, ["c"]) })]),
    PyValueError,
    "check GitHub access to PR status and closing references",
  );
  assert.deepEqual(state([page({ closingIssuesReferences: links([ref([1], 1)]) })]).result.at(-1), [
    "github.com/[1]#1",
  ]);
});

void test("github_landing_state reports a removal unless a retry already saw it (F5.9, Q14)", () => {
  const event = removal("R1");
  const removed = state([page({ timelineItems: { nodes: [{}, event] } })]);
  assert.deepEqual(removed.result, [HEAD, "main", "removed", py(event)]);
  assert.deepEqual(
    state([page({ timelineItems: { nodes: [event] } })], { retryRemoved: "R2" }).result[2],
    "removed",
  );
  assert.deepEqual(
    state([page({ timelineItems: { nodes: [event] } })], { retryRemoved: "" }).result[2],
    "removed",
  );
  assert.deepEqual(
    state([page({ merged: true, timelineItems: { nodes: [event] } })]).result[2],
    "merged",
  );
  assert.deepEqual(
    state([page({ timelineItems: { nodes: [event, { __typename: "AddedToMergeQueueEvent" }] } })])
      .result[2],
    "open",
  );
  assert.deepEqual(state([page({ timelineItems: { nodes: ["x"] } })]).result[2], "open");

  const confirmed: PyJson[] = [];
  const onRetryRemoved = (id: PyJson) => confirmed.push(id);
  const seen = { retryRemoved: "R1", onRetryRemoved };
  const pages = (second: unknown[]) => [
    page({ timelineItems: { nodes: [event] }, closingIssuesReferences: links([], true, "c1") }),
    page({ timelineItems: { nodes: second } }),
  ];
  assert.deepEqual(state(pages([event]), seen).result, [HEAD, "main", "open", []]);
  assert.deepEqual(confirmed, ["R1"], "every page showed the removal the retry saw");
  assert.deepEqual(state(pages([]), seen).result[2], "open");
  assert.deepEqual(
    state(pages([{ __typename: "AddedToMergeQueueEvent" }]), seen).result[2],
    "open",
  );
  assert.deepEqual(state(pages([removal("R2")]), seen).result[2], "removed");
  assert.deepEqual(confirmed, ["R1"], "a later page without that removal confirms nothing");
  assert.deepEqual(
    state([page({ timelineItems: { nodes: [event] } })], { retryRemoved: "R1" }).result[2],
    "open",
  );
  const nan = state([page({ timelineItems: { nodes: [removal("<NaN>")] } })], {
    retryRemoved: py("<NaN>"),
  });
  assert.equal(nan.result[2], "removed", "NaN != NaN when compared directly");
  const falsy = state([page({ timelineItems: { nodes: [removal(0)] } })], {
    retryRemoved: false,
    onRetryRemoved,
  });
  assert.equal(falsy.result[2], "removed", "a falsy retry id matches nothing");
  assert.equal(state([page({ timelineItems: { nodes: [removal(null)] } })]).result[2], "removed");
  const late = [
    page({ closingIssuesReferences: links([], true, "c1") }),
    page({ timelineItems: { nodes: [event] } }),
  ];
  assert.equal(state(late, seen).result[2], "open");
  assert.deepEqual(confirmed, ["R1"], "a removal the first page did not show confirms nothing");
});

void test("the closing reference reads take a repeated NaN cursor and a huge page (#1567 follow-ups)", () => {
  const closing = (outcomes: ExecOutcome[]) =>
    githubClosingIssues(context(outcomes).ctx, TARGET, HEAD, "main");
  const body = (references: unknown) =>
    reply({
      repository: {
        pullRequest: { headRefOid: HEAD, baseRefName: "main", closingIssuesReferences: references },
      },
    });
  const nan = body(links([ref("o/r", 1)], true, "<NaN>"));
  raises(
    () => closing([nan, nan]),
    PyValueError,
    "GitHub returned an invalid closing reference cursor",
  );
  const huge = Array.from({ length: 150_000 }, () => ref("o/r", 1));
  const big = state([page({ closingIssuesReferences: links(huge) })]).result[3];
  for (const refs of [closing([body(links(huge))]), big]) {
    // The length first: a failing deepEqual over 150,000 items costs gigabytes in node's diff.
    assert.ok(Array.isArray(refs) && refs.length === 1, "one reference");
    assert.deepEqual(refs, ["github.com/o/r#1"]);
  }
  raises(() => policyBlobDigest("\u00e9", ""), LandingInvariant);
  raises(() => policyBlobDigest(HEAD, "\u212a"), LandingInvariant);
  assert.equal(policyBlobDigest("", "").length, 64);
  assert.ok(validPolicyBlobOid("a".repeat(64)) && !validPolicyBlobOid(py(["a".repeat(64)])));
  for (const value of [
    "A".repeat(64),
    "a".repeat(63),
    "a".repeat(65),
    `${"a".repeat(64)}\n`,
    5,
    null,
    undefined,
  ])
    assert.ok(!validPolicyBlobOid(value), String(value));
});

void test("github_queue reads the branch queue, null when that read fails (F5.11-F5.14)", () => {
  const item = { repo: "forge.example/team/example", itemId: "7" };
  const queue = (outcome: ExecOutcome, now = 0, deadline?: number) => {
    const { ctx, seen } = context([outcome], now);
    return { result: githubQueue(ctx, item, "release/week#12+%", deadline), seen };
  };
  const found = queue(reply({ repository: { mergeQueue: { id: "Q" } } }));
  assert.equal(found.result, true);
  assert.deepEqual(found.seen[0]?.args, [
    "api",
    "--hostname",
    "forge.example",
    "graphql",
    "-f",
    `query=${GITHUB_QUEUE_QUERY}`,
    "-f",
    "owner=team",
    "-f",
    "name=example",
    "-f",
    "branch=release/week#12+%",
  ]);
  assert.equal(found.seen.at(0)?.timeoutMs, undefined);
  assert.equal(queue(reply({ repository: { mergeQueue: null } })).result, false);
  for (const mergeQueue of [
    {},
    { id: "" },
    { id: 5 },
    { id: null },
    "x",
    [],
    false,
    0,
    { id: ["Q"] },
  ])
    assert.equal(
      queue(reply({ repository: { mergeQueue } })).result,
      null,
      JSON.stringify(mergeQueue),
    );
  for (const outcome of [
    failed(),
    failed(2),
    reply(null),
    reply({}),
    reply({ repository: "x" }),
    { kind: "timeout" } as const,
  ])
    assert.equal(queue(outcome).result, null);
  assert.equal(queue({ kind: "error", message: "spawnSync gh ENOENT" }).result, null);
  assert.equal(
    queue({
      kind: "exit",
      status: 0,
      stdout: encoder.encode('{"errors":[]}'),
      stderr: new Uint8Array(),
    }).result,
    null,
  );
  assert.equal(
    queue({
      kind: "exit",
      status: 0,
      stdout: Uint8Array.from([0x7b, 0xff]),
      stderr: new Uint8Array(),
    }).result,
    null,
  );
  const late = queue(reply({ repository: { mergeQueue: { id: "Q" } } }), 100, 99);
  assert.deepEqual([late.result, late.seen.length], [null, 0]);
  assert.equal(
    queue(reply({ repository: { mergeQueue: { id: "Q" } } }), 85, 100).seen[0]?.timeoutMs,
    15_000,
  );
  const nul = context([]);
  assert.equal(githubQueue(nul.ctx, item, "a\u0000b"), null);
  for (const repo of ["o/r", "a/b/c/d", ""])
    raises(() => githubQueue(context([]).ctx, { repo, itemId: "7" }, "main"), LandingInvariant);

  assert.equal(
    queueRecovery(item, "release/week#12+%"),
    `gh api --hostname forge.example graphql -f 'query=${GITHUB_QUEUE_QUERY}' -f owner=team -f name=example -f 'branch=release/week#12+%'`,
  );
  assert.equal(
    queueRecovery({ repo: "github.com/o/r", itemId: "7" }, "it's"),
    `gh api --hostname github.com graphql -f 'query=${GITHUB_QUEUE_QUERY}' -f owner=o -f name=r -f 'branch=it'"'"'s'`,
  );
  for (const repo of ["o/r", "a/b/c/d"])
    raises(() => queueRecovery({ repo, itemId: "7" }, "main"), LandingInvariant);
});

void test("a policy snapshot rejects a _linked_issues list GitHub sent itself", () => {
  const read = (fields: Record<string, unknown>) => {
    const pullRequest = { headRefOid: HEAD, baseRefName: "main", ...fields };
    const outcome = reply({
      repository: { orchestrationBlob: null, agentsBlob: null, pullRequest },
    });
    return statusSnapshot(context([outcome]).ctx, "github.com", "o/r", "7", { policyRef: "main" });
  };
  // Python keeps that list and later tells it from the tuple a page it reads carries.
  raises(() => read({ _linked_issues: ["github.com/o/r#1"] }), LandingInvariant);
  const kept = read({ _linked_issues: ["x"], closingIssuesReferences: links([]) });
  assert.deepEqual((kept as PyObject).get("_linked_issues"), []);
});
