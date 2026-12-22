// Differential test of the GitHub landing operations against the Python oracle (cases.md F6, F7,
// Q11, Q22). The corpus is every `github_landing` call orch_landing's tests make, recorded with
// its gh runs and replayed with and without `verify_base`, and seeded generated calls: pulls,
// base refs, policy snapshots and enqueue answers GitHub may garble, required checks in each
// regime, the caller's holds, failed runs and deadlines.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import fc from "fast-check";

import {
  get,
  githubLanding,
  isDict,
  LandingRetry,
  PyFloat,
  pyJsonLoads,
  PyKeyError,
} from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";
import {
  b64,
  differential,
  dumps,
  generator,
  list,
  loaded,
  str,
  timing,
} from "./gh-harness.process.test.ts";
import type { Extra, Fn, Gen } from "./gh-harness.process.test.ts";

const PYTHON = String.raw`
def github_landing(s):
    seen = []
    def hook(name):
        mode = s.get(name)
        def call(*args):
            seen.append([name, *args])
            if mode == "raise": raise landing.LandingRetry(f"{name} held")
            if mode == "key": raise KeyError(name)
        return call if mode else None
    result = landing.github_landing(json.loads(s["request_json"]), "squash", verify_base=hook("verify"),
                                    timeout=s.get("timeout"), deadline=s.get("deadline"),
                                    before_mutate=hook("before"))
    return [result, seen]

FNS["github_landing"] = github_landing
`;

/** The caller's `verify_base` or `before_mutate`: records its arguments, then holds or raises. */
function hook(s: PyObject, name: string, seen: PyJson[]) {
  const mode = get(s, name) ?? null;
  if (mode === null || mode === false) return undefined;
  return (...args: PyJson[]) => {
    seen.push([name, ...args]);
    if (mode === "raise") throw new LandingRetry(`${name} held`);
    if (mode === "key") throw new PyKeyError(`'${name}'`);
  };
}
const FNS = new Map<string, Fn>([
  [
    "github_landing",
    (s, ctx) => {
      const seen: PyJson[] = [];
      const request = loaded(s, "request_json");
      assert.ok(isDict(request));
      const result = githubLanding(ctx, request, {
        ...timing(s),
        verifyBase: hook(s, "verify", seen),
        beforeMutate: hook(s, "before", seen),
      });
      return [result, seen];
    },
  ],
]);
const EXTRA: Extra = { python: PYTHON, fns: FNS };

const f = (value: number) => new PyFloat(value);
const NAN = f(Number.NaN);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const BASE = "b".repeat(40);
const OTHER = "e".repeat(40);
const SHA = "a".repeat(64);
const TARGET = "github.com/o/r#7";

const recorded = list(
  get(
    pyJsonLoads(
      readFileSync(new URL("fixtures/landing-github-calls.json", import.meta.url), "utf8"),
    ) as PyObject,
    "calls",
  ),
).filter(isDict);

/** A recorded call, as recorded and (for a queue) with `verify_base` flipped. */
function replayLanding(call: PyObject): unknown[] {
  const runs = list(get(call, "runs")).map((run) => {
    const outcome = get(run as PyObject, "outcome") as PyObject;
    if (outcome.has("timeout")) return { timeout: get(outcome, "timeout") };
    const [out, err] = [str(get(outcome, "stdout")), str(get(outcome, "stderr"))];
    return { exit: get(outcome, "exit"), out: b64(out), err: b64(err) };
  });
  const request = get(call, "request") as PyObject;
  const deadline = get(call, "deadline") ?? null;
  const spec = {
    request_json: dumps(request),
    timeout: get(call, "timeout") ?? null,
    ...(deadline === null ? {} : { deadline, clock: [f(0)] }),
    before: get(call, "before") === true ? "record" : null,
    runs,
  };
  const verify = get(call, "verify") === true;
  const flips = get(request, "operation") === "queue" ? [verify, !verify] : [verify];
  return flips.map((given) => ["github_landing", { ...spec, verify: given ? "record" : null }]);
}

const PENDING_ERROR = "GraphQL: Required status checks are pending (enqueuePullRequest)\n";
const ENTRY = { id: "MQE_1", enqueuedAt: "2026-01-02T00:00:00Z" };
const queued = (entry: unknown) =>
  dumps({ data: { enqueuePullRequest: { mergeQueueEntry: entry } } });
const ENQUEUED = [
  queued({ id: " \u3000" }),
  queued({ id: 5 }),
  queued(null),
  dumps({ data: { enqueuePullRequest: null } }),
  dumps({ data: {} }),
  dumps({ data: null }),
  dumps({ errors: [{ message: "Required status checks are pending" }], data: null }),
  dumps({ errors: [{ message: "Required status check CI is expected" }], data: null }),
  dumps({ errors: [{ message: "Pull request is not mergeable" }], data: null }),
  dumps({ errors: [{ message: "a" }, { message: "b" }], data: null }),
  dumps({ errors: [{ message: "x" }], data: { enqueuePullRequest: { mergeQueueEntry: ENTRY } } }),
];
// No deadline (most calls), 1 s left, none left, and time that runs out (or reaches the deadline)
// before the mutation.
const NONE: { deadline?: PyFloat; clock?: PyFloat[] }[] = Array.from({ length: 7 }, () => ({}));
const DEADLINES = [
  ...NONE,
  { deadline: f(100), clock: [f(99)] },
  { deadline: f(100), clock: [f(100)] },
  { deadline: f(100), clock: [f(85), f(85), f(85), f(101)] },
  { deadline: f(100), clock: [f(85), f(85), f(85), f(100)] },
];

/** A seeded op's picks; `odd` keeps a clean op (half of them) mostly on the happy path. */
interface Draw extends Gen {
  odd: (odds: number) => boolean;
  timed: boolean;
}

/** A run's outcome: mostly the body, else a failure; only a timed call can time out. */
function runOf(gen: Draw, body: string, enqueue = false): unknown {
  if (gen.odd(0.02) && gen.timed) return { timeout: true };
  if (gen.odd(0.01)) return { oserror: gen.pick(["ENOENT", "EACCES"]) };
  if (gen.odd(0.03)) {
    const err = enqueue
      ? gen.pick([PENDING_ERROR, "HTTP 502\n", ""])
      : "gh: Not Found (HTTP 404)\n";
    return { exit: 1, out: b64(gen.pick(["", body])), err: b64(err) };
  }
  const garbage = ["{", "[]", '{"a":1,"a":2}', new Uint8Array([0xff])];
  if (gen.odd(0.01)) return { exit: 0, out: b64(gen.pick(garbage)), err: "" };
  return { exit: 0, out: b64(body), err: "" };
}

/** Drops each key with a small chance, so every subscript meets a missing field. */
const garble = (gen: Draw, value: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(() => !gen.odd(0.012)));

/** `value` mostly, else one of `others`. */
const mostly = (gen: Draw, odds: number, value: unknown, others: readonly unknown[]): unknown =>
  gen.odd(odds) ? gen.pick(others) : value;

function pullOf(gen: Draw, branch: unknown, head: unknown): Record<string, unknown> {
  const repo = mostly(gen, 0.04, "o/r", ["O/R", "o/s", 5, ["o/r"]]);
  const pull: Record<string, unknown> = {
    node_id: mostly(gen, 0.03, "PR_7", [7, null, "PR\u00007"]),
    number: mostly(gen, 0.04, 7, [8, "7", f(7), true]),
    state: mostly(gen, 0.06, "open", ["closed", "OPEN", null, ["open"]]),
    draft: mostly(gen, 0.08, false, [true, 1, "", null, 0]),
    merged: gen.pick([false, false, true, 1]),
    head: garble(gen, { sha: head }),
    base: garble(gen, { ref: branch, sha: BASE, repo: garble(gen, { full_name: repo }) }),
  };
  const body = gen.maybe(0.3, () => gen.pick(["Closes #1", null, 5]));
  if (body !== undefined) pull["body"] = body;
  return garble(gen, pull);
}

function refOf(gen: Draw, branch: unknown): Record<string, unknown> {
  const name = mostly(gen, 0.04, `refs/heads/${String(branch)}`, ["refs/tags/v1", 5]);
  const type = mostly(gen, 0.04, "commit", ["tag", null]);
  return garble(gen, { ref: name, object: garble(gen, { type, sha: BASE }) });
}

/** The policy snapshot `_github_status` reads: the range, the queue entry, checks and closing refs. */
function snapshotOf(gen: Draw, branch: unknown, head: unknown, refs: number[]): string {
  const contexts = Array.from({ length: Math.floor(gen.next() * 3) }, () => ({
    name: gen.pick(["CI", "lint", "docs"]),
    conclusion: gen.pick(["SUCCESS", "SUCCESS", "SUCCESS", "SUCCESS", "FAILURE", null, "PENDING"]),
    isRequired: mostly(gen, 0.1, true, [false, null]),
  }));
  const page = { hasNextPage: false, endCursor: null };
  const commit = {
    oid: mostly(gen, 0.03, head, [OTHER]),
    statusCheckRollup: { contexts: { nodes: contexts, pageInfo: page } },
  };
  const nodes = refs.map((number) => ({ number, repository: { nameWithOwner: "o/r" } }));
  const pull = {
    headRefOid: mostly(gen, 0.03, head, [OTHER]),
    baseRefName: mostly(gen, 0.03, branch, ["dev"]),
    merged: gen.odd(0.04),
    mergeCommit: { oid: OTHER },
    mergeQueueEntry: gen.odd(0.06) ? gen.pick([ENTRY, ENTRY, "queued"]) : null,
    mergeStateStatus: "BLOCKED",
    timelineItems: { nodes: [] },
    commits: { nodes: [{ commit }] },
    closingIssuesReferences: { nodes, pageInfo: page },
  };
  const blob = mostly(gen, 0.05, { __typename: "Blob", oid: SHA }, [null, { oid: 5 }]);
  const tip = mostly(gen, 0.05, { target: { oid: BASE } }, [null, { target: {} }]);
  // GitHub's answer may carry the fields the snapshot adds itself (#861 R1).
  const tip0 = { _base_tip_oid: BASE };
  const carried =
    branch === "" || gen.odd(0.04)
      ? gen.pick([
          tip0,
          tip0,
          { ...tip0, _policy_blob_present: true, _policy_blob_oid: SHA },
          { ...tip0, _policy_blob_present: false },
        ])
      : {};
  const pullRequest = garble(gen, { ...pull, ...carried });
  const repository = { orchestrationBlob: blob, agentsBlob: null, baseRef: tip, pullRequest };
  return dumps({ data: { repository } });
}

const LINKED = [[], "x", null, { a: 1 }, ["github.com/o/r#2"]];
function requestOf(gen: Draw, operation: unknown, branch: unknown, refs: number[]) {
  const target = mostly(gen, 0.05, TARGET, ["GitHub.com/o/r#7", "o/r#7", "github.com/o/r#07", 7]);
  const request: Record<string, unknown> = { operation, target };
  if (operation === "read" && gen.next() < 0.15) request["merged"] = gen.pick([true, 1, false]);
  if (operation !== "queue" && operation !== "merge" && operation !== "status") return request;
  request["repo"] = mostly(gen, 0.03, "github.com/o/r", ["github.com/O/R"]);
  request["expected_base_ref"] = mostly(gen, 0.03, branch, ["dev"]);
  request["expected_head"] = mostly(gen, 0.03, HEAD, [OTHER, NAN, 5]);
  request["expected_base"] = mostly(gen, 0.04, BASE, [OTHER]);
  const live = refs.map((number) => `github.com/o/r#${number}`);
  const issues = gen.maybe(0.45, () => mostly(gen, 0.1, live, LINKED));
  if (issues !== undefined) request["expected_linked_issues"] = issues;
  const regimes = ["in-queue", "in-queue", "before-enqueue", "before-enqueue", "auto", "", null, 5];
  const regime = gen.maybe(0.6, () => gen.pick(regimes));
  if (regime !== undefined) request["merge_queue_checks"] = regime;
  const oneCall = gen.maybe(0.3, () => gen.pick([true, false, 1]));
  if (oneCall !== undefined) request["one_call"] = oneCall;
  if (operation === "status") {
    request["admitted"] = gen.pick([false, true]);
    request["enqueued_at"] = gen.pick(["2026-01-01T00:00:00Z", null]);
  }
  return garble(gen, request);
}

const OPERATIONS = ["queue", "queue", "queue", "queue", "read", "read", "status", "merge"];
const BRANCHES = ["release/week#12+%", "\u00e9t\u00e9", "", 5, null, "a\ud800"];
function generatedOp(seed: number, forced?: string): unknown {
  const base = generator(seed);
  const noise = base.next() < 0.5 ? 0.1 : 1;
  const limits = { timeout: base.pick([null, null, 15, f(0.5)]), ...base.pick(DEADLINES) };
  const timed = limits.timeout !== null || limits.deadline !== undefined;
  const gen: Draw = { ...base, odd: (odds) => base.next() < odds * noise, timed };
  const operation = mostly(gen, 0.03, gen.pick(OPERATIONS), ["land", 5]);
  const branch = forced ?? mostly(gen, 0.1, "main", BRANCHES);
  const head = mostly(gen, 0.03, HEAD, [OTHER, 5]);
  const refs = gen.pick([[], [1], [1, 2]]);
  const [pull, ref] = [dumps(pullOf(gen, branch, head)), dumps(refOf(gen, branch))];
  const snapshot = snapshotOf(gen, branch, head, refs);
  const bodies = operation === "status" ? [snapshot, snapshot] : [pull, ref, snapshot];
  const runs = bodies.map((body) => runOf(gen, body));
  const entry = queued(gen.pick([ENTRY, ENTRY, ENTRY, { id: "MQE_2" }, { id: " \u3000" }]));
  runs.push(runOf(gen, mostly(gen, 0.25, entry, ENQUEUED) as string, true));
  const mode = (absent: number) =>
    gen.next() < absent ? null : gen.odd(0.4) ? gen.pick(["raise", "key"]) : "record";
  return [
    "github_landing",
    {
      request_json: dumps(requestOf(gen, operation, branch, refs)),
      verify: mode(0.5),
      before: mode(0.4),
      ...limits,
      runs,
    },
  ];
}

/** The label prefix of a raise with this class and text (labels keep 70 characters). */
const raising = (cls: string, text: string) =>
  `github_landing ${JSON.stringify(["raise", cls, text]).slice(0, -2).slice(0, 70)}`;

void test("recorded github_landing calls match the Python oracle", () => {
  const { reached } = differential(recorded.flatMap(replayLanding), [], EXTRA);
  reached('github_landing ["ok",["l",[["s","2026', 20);
  reached('github_landing ["ok",["l",[["d"', 10);
  reached(raising("PendingRequiredChecks", "wait for required checks"), 5);
  reached(raising("UnknownRequiredChecks", "GitHub required checks are unknown"), 5);
  for (const cls of ["LandingRetry", "QueueOutcomeUnknown"])
    reached(raising(cls, "GitHub enqueuePullRequest failed"), 20);
});

void test("generated github_landing calls match the Python oracle", () => {
  const generated = fc
    .sample(fc.integer(), { numRuns: 3200, seed: 617_84 })
    .map((seed) => generatedOp(seed));
  // An empty base branch, whose answer may carry the base tip alone (#861 R1).
  generated.push(
    ...fc.sample(fc.integer(), { numRuns: 100, seed: 861 }).map((seed) => generatedOp(seed, "")),
  );
  const { deferred, reached } = differential([], generated, EXTRA);
  assert.ok(deferred < generated.length * 0.05, `${deferred} of ${generated.length} deferred`);
  reached('github_landing ["ok",["l",[["s","2026', 100);
  reached('github_landing ["ok",["l",[["n"]', 20);
  reached('github_landing ["ok",["l",[["d"', 100);
  const retry = [
    "GitHub enqueue pre-check failed (read the pull",
    "GitHub enqueue pre-check failed (read the targe",
    "GitHub enqueue pre-check failed (read the PR no",
    "GitHub enqueue pre-check failed (read required",
    "GitHub pre-check failed (read the pull request)",
    "GitHub pre-check failed (PR is closed)",
    "GitHub pre-check failed (PR is a draft)",
    "GitHub merge pre-check failed (read the pull",
    "forge range changed before execution",
    "forge linked issues changed before execution",
    "target base tip could not be verified",
    "target policy blob could not be verified",
    "GitHub already reports the PR merged",
    "GitHub enqueuePullRequest failed",
    "verify held",
    "before held",
  ];
  for (const text of retry) reached(raising("LandingRetry", text), 3);
  for (const text of ["GitHub enqueuePullRequest failed", "GitHub enqueuePullRequest returned"])
    reached(raising("QueueOutcomeUnknown", text), 3);
  reached(raising("PendingRequiredChecks", "wait for required checks"), 30);
  reached(raising("FailedRequiredChecks", "required checks failed"), 5);
  reached(raising("UnknownRequiredChecks", "GitHub"), 3);
  for (const text of [
    "use read, merge, queue or status",
    "pass a GitHub target",
    "use the canonical GitHub repository",
    "GitHub no longer reports the pull request as merged",
    "read the exact GitHub base branch ref",
    "GitHub direct merge cannot condition",
    "GitHub queue status failed",
  ])
    reached(raising("ValueError", text), 3);
  reached('github_landing ["raise","TypeError"', 3);
});
