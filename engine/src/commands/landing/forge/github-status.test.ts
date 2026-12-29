// The queue status a PR's snapshots show (cases.md F4.10-F4.16, Q12, Q13): the policy facts a
// snapshot carries, the merged, pending, removed and not admitted statuses, the required check
// pages read at one range, and the fallback read without checks. Each row names the exception
// Python raises, or the defer where only Python could answer.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome, ExecRequest } from "../../../core/git-exec.ts";
import {
  CalledProcessError,
  githubStatus,
  LandingRetry,
  nextCursor,
  PyAttributeError,
  PyFloat,
  pyJsonLoads,
  PyKeyError,
  PyTypeError,
  PyValueError,
  queueStatus,
  sameItem,
  statusBlobMeta,
  TimeoutExpired,
  textAbove,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { GhContext, NextPage, PyJson, PyObject } from "./entry.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "e".repeat(40);
const SHA = "a".repeat(64);
/** A JSON value as Python decodes it; the text `"<NaN>"` stands for a NaN literal. */
const py = (value: unknown): PyJson =>
  pyJsonLoads(JSON.stringify(value).replaceAll('"<NaN>"', "NaN"));
const dict = (value: unknown): PyObject => py(value) as PyObject;
const entries = (value: unknown): [string, PyJson][] => [...dict(value)];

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

/** A check rollup on `head` with one page of contexts. */
const commits = (nodes: unknown[], pageInfo: unknown = { hasNextPage: false }, head = HEAD) => ({
  nodes: [{ commit: { oid: head, statusCheckRollup: { contexts: { nodes, pageInfo } } } }],
});
const check = (name: string, conclusion: string | null, isRequired: unknown = true) => ({
  name,
  conclusion,
  isRequired,
});
/** A snapshot's pull request at HEAD on main, with no queue entry. */
const pull = (fields: Record<string, unknown> = {}) => ({
  headRefOid: HEAD,
  baseRefName: "main",
  merged: false,
  mergeQueueEntry: null,
  mergeStateStatus: "BLOCKED",
  timelineItems: { nodes: [] },
  commits: commits([]),
  ...fields,
});
const request = (fields: Record<string, unknown> = {}) =>
  dict({ expected_head: HEAD, expected_base_ref: "main", admitted: false, ...fields });
const META = {
  _policy_blob_present: true,
  _policy_blob_oid: SHA,
  _base_tip_oid: OTHER,
  _linked_issues: ["github.com/o/r#1"],
};
const STATUS_META = {
  policy_blob_present: true,
  policy_blob_oid: SHA,
  base_tip_oid: OTHER,
  linked_issues: ["github.com/o/r#1"],
};

/** A `next_page` that returns `pages` in turn and records each cursor. */
function pages(...later: unknown[]): NextPage & { cursors: PyJson[] } {
  const cursors: PyJson[] = [];
  const next = (cursor: PyJson) => {
    cursors.push(cursor);
    assert.ok(later.length > 0, "unexpected page");
    return py(later.shift());
  };
  return Object.assign(next, { cursors });
}
const none = pages();
const status = (value: unknown, req: PyObject = request(), next: NextPage = none, require = true) =>
  [...queueStatus(py(value), req, next, require)] as unknown[];

void test("item comparison, cursors and text order follow Python (F1 of #1567)", () => {
  const nan = new PyFloat(Number.NaN);
  assert.ok(sameItem(nan, new PyFloat(Number.NaN)), "json.loads returns one NaN object");
  assert.ok(sameItem(py(["a", "<NaN>"]), py(["a", "<NaN>"])) && !sameItem(py(["a"]), py(["a", 1])));
  assert.ok(!sameItem(py(["a"]), py(["b"])) && sameItem(true, 1) && !sameItem("1", 1));
  assert.ok(!sameItem(py(["a", "b"]), py(["a", "c"])) && !sameItem(nan, 1) && !sameItem(nan, null));
  assert.ok(!sameItem(new PyFloat(1), new PyFloat(2)) && sameItem(new PyFloat(1), 1));
  assert.ok(sameItem(py([{}]), py([{}])) && !sameItem(py({ a: 1 }), py({ a: 2 })));
  assert.ok(!sameItem(py({ a: null }), py({ b: null })) && !sameItem(py({}), py({ a: 1 })));
  const cursors: PyJson[] = [];
  const invalid = "invalid cursor";
  assert.equal(nextCursor("c1", cursors, invalid), "c1");
  assert.equal(nextCursor(nan, cursors, invalid), nan);
  assert.deepEqual(cursors, ["c1", nan]);
  for (const cursor of ["c1", new PyFloat(Number.NaN), "", null, undefined, 0, false])
    raises(() => nextCursor(cursor, cursors, invalid), PyValueError, invalid);
  raises(() => nextCursor(py(["c"]), cursors, invalid), PyTypeError, "unhashable type");
  assert.ok(textAbove("2026-02", "2026-01") && !textAbove("2026-01", "2026-01"));
  assert.ok(textAbove("\uffff", "\ue000"));
  assert.ok(textAbove("😀", "\uffff")); // U+1F600 sorts above U+FFFF
  assert.ok(!textAbove("\uffff", "😀"));
});

void test("_status_blob_meta names the snapshot's policy facts in Python's order", () => {
  assert.deepEqual([...statusBlobMeta(py({ ...META, headRefOid: HEAD }))], entries(STATUS_META));
  assert.deepEqual(
    [...statusBlobMeta(py({ _linked_issues: [], _policy_blob_present: false }))],
    entries({ policy_blob_present: false, policy_blob_oid: null, linked_issues: [] }),
  );
  assert.deepEqual([...statusBlobMeta(py({ _base_tip_oid: null }))], [["base_tip_oid", null]]);
  assert.deepEqual([...statusBlobMeta(py({ _policy_blob_oid: SHA }))], []);
  // Python's `in` reads a list's items and a str's substrings; only a hit subscripts the value.
  for (const value of [[], "", "abc", ["x", 1, null], ["<NaN>"], { _policy_blob_oid: SHA }])
    assert.deepEqual([...statusBlobMeta(py(value))], []);
  const typeErrors = [null, 5, true, 1.5, ["_base_tip_oid"], ["_policy_blob_present", "y"]];
  for (const value of [...typeErrors, "_linked_issues", "x_base_tip_oidy"])
    raises(() => statusBlobMeta(py(value)), PyTypeError);
});

void test("_queue_status: a moved range, a merge and a queue entry (F4.10-F4.12)", () => {
  const changed = { reason: "PR head or target changed" };
  for (const fields of [{ headRefOid: OTHER }, { baseRefName: "dev" }, { headRefOid: "<NaN>" }]) {
    const moved = pull({ ...fields, ...META });
    // NaN != NaN when compared directly, even when json.loads returns one object for both.
    const expected =
      fields.headRefOid === "<NaN>" ? request({ expected_head: "<NaN>" }) : request();
    assert.deepEqual(
      status(moved, expected),
      entries({ status: "not admitted", ...changed, range_changed: true, ...STATUS_META }),
    );
    assert.deepEqual(
      status(moved, request({ admitted: 1 })),
      entries({ status: "removed", ...changed, ...STATUS_META }),
    );
  }
  assert.deepEqual(
    status(pull({ merged: 1, mergeCommit: { oid: OTHER } })),
    entries({ status: "merged", sha: OTHER }),
  );
  raises(() => status(pull({ merged: true })), PyKeyError, "'mergeCommit'");
  raises(() => status(pull({ merged: true, mergeCommit: null })), PyTypeError);
  assert.deepEqual(
    status(pull({ mergeQueueEntry: { enqueuedAt: "t" }, ...META }), request({ admitted: true })),
    entries({ status: "pending", enqueued_at: "t", ...STATUS_META }),
  );
  assert.deepEqual(
    status(pull({ mergeQueueEntry: { id: "E" } })),
    entries({ status: "pending", enqueued_at: null }),
  );
  for (const entry of ["x", [1], true])
    raises(() => status(pull({ mergeQueueEntry: entry })), PyAttributeError);
  raises(() => status(pull({ mergeQueueEntry: undefined })), PyKeyError, "'mergeQueueEntry'");
  assert.equal(status(pull({ mergeQueueEntry: {} }))[0]?.toString(), "status,not admitted");
  raises(() => status(pull(), dict({ expected_head: HEAD })), PyKeyError, "'expected_base_ref'");
  raises(
    () => status(pull(), dict({ expected_head: HEAD, expected_base_ref: "main" })),
    PyKeyError,
  );
  raises(() => status(pull({ headRefOid: undefined })), PyKeyError, "'headRefOid'");
});

void test("_queue_status: the required checks on every page, at one range (F4.13, Q12)", () => {
  const notAdmitted = (state: string, pending: string[], failed: string[], meta = {}) =>
    entries({
      status: "not admitted",
      reason: `no queue entry (merge state ${state})`,
      pending_checks: pending,
      failed_checks: failed,
      ...meta,
    });
  const nodes = [
    check("lint", "FAILURE"),
    check("CI", "SUCCESS"),
    check("docs", null),
    check("opt", "FAILURE", false),
    { context: "ci/b", state: "PENDING", isRequired: true },
  ];
  assert.deepEqual(
    status(pull({ commits: commits(nodes) })),
    notAdmitted("BLOCKED", ["ci/b", "docs"], ["lint"]),
  );
  for (const [state, shown] of [
    [null, "unknown"],
    ["", "unknown"],
    [0, "unknown"],
    ["two\nlines\u001b[1m", "two lines"],
  ])
    assert.deepEqual(status(pull({ mergeStateStatus: state })), notAdmitted(String(shown), [], []));
  assert.deepEqual(status(pull({ mergeStateStatus: undefined })), notAdmitted("unknown", [], []));
  for (const state of [5, ["x"], true])
    raises(() => status(pull({ mergeStateStatus: state })), PyTypeError);
  // Without checks the rollup is never read, so even a missing one gives no names.
  assert.deepEqual(
    status(pull({ commits: undefined }), request(), none, false),
    notAdmitted("BLOCKED", [], []),
  );
  raises(
    () => status(pull({ commits: undefined })),
    PyValueError,
    "GitHub returned incomplete commits connection",
  );
  raises(
    () => status(pull({ commits: commits([{ name: "CI", conclusion: "SUCCESS" }]) })),
    UnknownRequiredChecks,
    "GitHub required checks are unknown: check is missing boolean isRequired",
  );
  assert.deepEqual(
    status(pull({ commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: null } }] } })),
    notAdmitted("BLOCKED", [], []),
  );

  const incomplete = "GitHub returned incomplete required check pagination";
  for (const info of [null, [], {}, { hasNextPage: "true" }, { hasNextPage: null }])
    raises(() => status(pull({ commits: commits([], info) })), PyValueError, incomplete);
  const invalid = "GitHub returned an invalid required check cursor";
  for (const cursor of [undefined, null, "", 0, false])
    raises(
      () => status(pull({ commits: commits([], { hasNextPage: true, endCursor: cursor }) })),
      PyValueError,
      invalid,
    );
  raises(
    () => status(pull({ commits: commits([], { hasNextPage: true, endCursor: ["c"] }) })),
    PyTypeError,
    "unhashable type",
  );

  const more = (cursor: unknown, page: unknown[] = []) =>
    commits(page, { hasNextPage: true, endCursor: cursor });
  const next = pages(
    pull({ commits: more("c2", [check("e2e", "PENDING")]) }),
    pull({ commits: commits([check("lint", "SUCCESS")]) }),
  );
  assert.deepEqual(
    status(pull({ commits: more("c1", nodes.slice(0, 2)) }), request(), next),
    notAdmitted("BLOCKED", ["e2e"], ["lint"]),
  );
  assert.deepEqual(next.cursors, ["c1", "c2"]);
  for (const repeated of ["c1", "<NaN>"]) {
    const loop = pages(pull({ commits: more(repeated) }));
    raises(() => status(pull({ commits: more(repeated) }), request(), loop), PyValueError, invalid);
  }
  raises(
    () =>
      status(
        pull({ commits: more("c1") }),
        request(),
        pages(pull({ commits: { nodes: [{ commit: { oid: HEAD, statusCheckRollup: null } }] } })),
      ),
    PyValueError,
    incomplete,
  );
  raises(
    () =>
      status(
        pull({ commits: more("c1") }),
        request(),
        pages(pull({ commits: commits([], {}, OTHER) })),
      ),
    UnknownRequiredChecks,
  );

  // A later page at another range ends the read; one merged or queued shows that status.
  const range = entries({
    status: "not admitted",
    reason: "PR head or target changed",
    range_changed: true,
  });
  for (const moved of [{ headRefOid: OTHER }, { baseRefName: "dev" }, { headRefOid: "<NaN>" }])
    assert.deepEqual(status(pull({ commits: more("c1") }), request(), pages(pull(moved))), range);
  raises(
    () => status(pull({ commits: more("c1") }), request(), pages({ headRefOid: HEAD })),
    PyKeyError,
    "'baseRefName'",
  );
  raises(
    () => status(pull({ commits: more("c1") }), request(), pages(pull({ merged: undefined }))),
    PyKeyError,
    "'merged'",
  );
  assert.deepEqual(
    status(
      pull({ commits: more("c1") }),
      request(),
      pages(pull({ merged: true, mergeCommit: { oid: OTHER } })),
    ),
    entries({ status: "merged", sha: OTHER }),
  );
  assert.deepEqual(
    status(
      pull({ commits: more("c1") }),
      request(),
      pages(pull({ mergeQueueEntry: { enqueuedAt: "t" } })),
    ),
    entries({ status: "pending", enqueued_at: "t" }),
  );

  // Policy facts must hold on every page: equal, present and a valid digest.
  const moved = "forge base, policy blob, or linked issues changed while reading required checks";
  const first = pull({ commits: more("c1"), ...META });
  for (const later of [
    { _base_tip_oid: HEAD },
    { _linked_issues: [] },
    { _policy_blob_oid: undefined },
    { _base_tip_oid: undefined },
    { _extra: 1, _base_tip_oid: undefined, _linked_issues: undefined },
  ])
    raises(() => status(first, request(), pages(pull({ ...META, ...later }))), LandingRetry, moved);
  for (const bad of [
    { _policy_blob_present: 0 },
    { _policy_blob_oid: "b".repeat(63) },
    { _policy_blob_oid: null },
  ]) {
    const meta = { ...META, ...bad };
    raises(
      () => status(pull({ commits: more("c1"), ...meta }), request(), pages(pull(meta))),
      LandingRetry,
      moved,
    );
  }
  const nan = { ...META, _base_tip_oid: "<NaN>", _linked_issues: ["<NaN>"] };
  const kept = {
    ...STATUS_META,
    base_tip_oid: new PyFloat(Number.NaN),
    linked_issues: [new PyFloat(Number.NaN)],
  };
  assert.deepEqual(status(pull({ commits: more("c1"), ...nan }), request(), pages(pull(nan))), [
    ...notAdmitted("BLOCKED", [], []).slice(0, 4),
    ...Object.entries(kept),
  ]);
  // Other keys of the same count differ, even where `.get` reads None for both.
  raises(
    () =>
      status(
        pull({ commits: more("c1"), _base_tip_oid: null }),
        request(),
        pages(pull({ _linked_issues: null })),
      ),
    LandingRetry,
    moved,
  );
  const loose = { _base_tip_oid: OTHER };
  assert.deepEqual(
    status(pull({ commits: more("c1"), ...loose }), request(), pages(pull(loose))),
    notAdmitted("BLOCKED", [], [], { base_tip_oid: OTHER }),
  );
  assert.deepEqual(status(pull({ commits: more("c1") }), request(), pages(pull(META))).length, 4);
});

void test("the all-skipped decision waits for the complete required rollup", () => {
  const first = pull({
    commits: commits([check("CI", "SKIPPED")], { hasNextPage: true, endCursor: "next" }),
  });
  const next = (conclusion: string) =>
    pages(pull({ commits: commits([check("Lint", conclusion)]) }));
  const skipped = queueStatus(py(first), request(), next("NEUTRAL"));
  assert.deepEqual(skipped.get("pending_checks"), ["CI", "Lint"]);
  assert.deepEqual(queueStatus(py(first), request(), next("SUCCESS")).get("pending_checks"), []);
  const pending = queueStatus(py(first), request(), next("PENDING"));
  assert.deepEqual(pending.get("pending_checks"), ["Lint"]);
  assert.equal(pending.has("checks_guidance"), false);
});

void test("_queue_status: an admitted PR without an entry was removed (F4.14, Q13)", () => {
  const removed = (reason: unknown) => entries({ status: "removed", reason });
  const fallback = "no queue entry and GitHub supplied no reason";
  const admitted = (enqueued: unknown) => request({ admitted: true, enqueued_at: enqueued });
  const events = (nodes: unknown) => pull({ timelineItems: { nodes } });
  const late = { createdAt: "2026-01-03T00:00:00Z", reason: "CI failed" };
  assert.deepEqual(status(events([late]), admitted("2026-01-02T00:00:00Z")), removed("CI failed"));
  assert.deepEqual(
    status(events([{}, late]), admitted("2026-01-02T00:00:00Z")),
    removed("CI failed"),
  );
  assert.deepEqual(status(events([late]), admitted("2026-01-03T00:00:00Z")), removed(fallback));
  assert.deepEqual(status(events([late]), admitted("2026-01-04")), removed(fallback));
  assert.deepEqual(status(events([{ ...late, reason: "" }]), admitted("2026")), removed(fallback));
  assert.deepEqual(status(events([{ ...late, reason: ["x"] }]), admitted("2026")), removed(["x"]));
  assert.deepEqual(status(events([]), admitted("2026")), removed(fallback));
  // Without a str enqueue time or with no events, the events are never subscripted.
  for (const enqueued of [undefined, null, 5])
    assert.deepEqual(status(events("x"), admitted(enqueued)), removed(fallback));
  assert.deepEqual(status(events({}), admitted("2026")), removed(fallback));
  assert.deepEqual(status(events(0), admitted("2026")), removed(fallback));
  raises(() => status(events({ a: 1 }), admitted("2026")), PyKeyError, "-1");
  for (const nodes of ["x", 5, true, [5], [[late]]])
    raises(() => status(events(nodes), admitted("2026")), PyTypeError);
  raises(() => status(events([{ reason: "x" }]), admitted("2026")), PyKeyError, "'createdAt'");
  raises(() => status(events([{ createdAt: "2027" }]), admitted("2026")), PyKeyError, "'reason'");
  for (const created of [5, null, ["2027"]])
    raises(
      () => status(events([{ createdAt: created, reason: "x" }]), admitted("2026")),
      PyTypeError,
    );
  assert.deepEqual(
    status(events([{ createdAt: "😀", reason: "x" }]), admitted("\uffff")),
    removed("x"),
  );
  raises(
    () => status(pull({ timelineItems: undefined }), admitted("2026")),
    PyKeyError,
    "'timelineItems'",
  );
});

/** A context whose `Exec` pops scripted outcomes and records each request. */
function context(outcomes: ExecOutcome[]) {
  const seen: ExecRequest[] = [];
  const exec: Exec = (req) => {
    seen.push(req);
    const outcome = outcomes.shift();
    assert.ok(outcome, "unexpected gh run");
    return outcome;
  };
  const ctx: GhContext = {
    exec,
    clock: { monotonic: () => 0 },
    probe: () => "runs",
    plain: () => true,
    cwd: "/repo",
    env: { PATH: "/bin" },
  };
  return { ctx, seen };
}
const encoder = new TextEncoder();
const answer = (pullRequest: unknown): ExecOutcome => ({
  kind: "exit",
  status: 0,
  stdout: encoder.encode(JSON.stringify({ data: { repository: { pullRequest } } })),
  stderr: new Uint8Array(),
});
const failed: ExecOutcome = {
  kind: "exit",
  status: 1,
  stdout: new Uint8Array(),
  stderr: encoder.encode("gh: Bad credentials (HTTP 401)\n"),
};

void test("_github_status reads the status, or falls back to one without checks (F4.15, F4.16)", () => {
  const read = (outcomes: ExecOutcome[], req: PyObject = request(), fallback = true) => {
    const { ctx, seen } = context(outcomes);
    const result = githubStatus(ctx, "github.com", "o/r", "7", req, {
      allowStatusFallback: fallback,
      timeout: 15,
    });
    return { result: [...result] as unknown[], seen };
  };
  const plain = read([answer(pull({ commits: commits([check("CI", "FAILURE")]) }))]);
  assert.deepEqual(
    plain.result,
    entries({
      status: "not admitted",
      reason: "no queue entry (merge state BLOCKED)",
      pending_checks: [],
      failed_checks: ["CI"],
    }),
  );
  assert.equal(plain.seen.length, 1);
  assert.ok((plain.seen[0]?.args.join(" ") ?? "").includes("commits(last:1)"));
  assert.equal(plain.seen[0]?.timeoutMs, 15_000);

  const paged = read([
    answer(pull({ commits: commits([], { hasNextPage: true, endCursor: "c1" }) })),
    answer(pull()),
  ]);
  assert.deepEqual(paged.seen[1]?.args.slice(-2), ["-f", "cursor=c1"]);

  const rest = {
    status: "not admitted",
    reason: "no queue entry (merge state BLOCKED)",
    pending_checks: [],
    failed_checks: [],
  };
  const broken = pull({ commits: commits([], {}) });
  const errored = read([answer(broken), answer(broken)]);
  assert.deepEqual(
    errored.result,
    entries({ ...rest, checks_error: "GitHub returned incomplete required check pagination" }),
  );
  assert.ok(
    !(errored.seen[1]?.args.join(" ") ?? "").includes("commits(last:1)"),
    "the fallback reads no checks",
  );
  const ran = read([failed, answer(pull())]);
  assert.deepEqual(
    ran.result,
    entries({ ...rest, checks_error: "gh: Bad credentials (HTTP 401)" }),
  );
  const unknown = read([answer(pull({ commits: commits([], undefined, OTHER) })), answer(pull())]);
  assert.deepEqual(
    unknown.result,
    entries({
      ...rest,
      checks_error:
        "GitHub required checks are unknown: check-rollup commit differs from the PR head",
      checks_guidance: `verify required checks on ${HEAD} with gh pr checks 7 --repo github.com/o/r --web, then use the repository's Land process`,
    }),
  );
  const boolHead = read(
    [
      answer(pull({ headRefOid: true, commits: commits([], undefined, OTHER) })),
      answer(pull({ headRefOid: true })),
    ],
    request({ expected_head: true }),
  );
  assert.equal(
    boolHead.result.at(-1)?.toString(),
    "checks_guidance,verify required checks on True with gh pr checks 7 --repo github.com/o/r --web, then use the repository's Land process",
  );
  const { ctx } = context([answer(broken)]);
  raises(
    () => githubStatus(ctx, "github.com", "o/r", "7", request()),
    PyValueError,
    "GitHub returned incomplete required check pagination",
  );
  raises(() => read([answer(broken)], request(), false), PyValueError);
  raises(() => read([failed], request(), false), CalledProcessError);
  raises(() => read([{ kind: "timeout" }]), TimeoutExpired);
  raises(() => read([answer(pull({ merged: undefined }))]), PyKeyError, "'merged'");
  assert.deepEqual(
    read(
      [answer(pull({ headRefOid: [1], mergeQueueEntry: { enqueuedAt: "now" } }))],
      request({ expected_head: [true] }),
    ).result,
    entries({ status: "pending", enqueued_at: "now" }),
  );
});
