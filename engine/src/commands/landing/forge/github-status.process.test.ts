// Differential test of the queue status, landing state and merge queue reads against the Python
// oracle (cases.md F4.10-F4.16, F5.7-F5.14, Q12-Q14). The corpus is every snapshot, landing state
// and merge queue call orch_landing's tests make (teed from their gh doubles), replayed through
// `_github_status`, `_queue_status`, `github_landing_state`, `github_queue` and the preflight's
// recovery command, and seeded generated responses: required check pages and cursors (a repeated
// NaN among them), ranges and policy facts that move between pages, removal events and times,
// timeline and queue shapes GitHub may garble, and failed runs.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import {
  get,
  githubLandingState,
  githubQueue,
  githubStatus,
  isDict,
  PyFloat,
  pyJsonLoads,
  queueRecovery,
  queueStatus,
  statusBlobMeta,
} from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";
import {
  b64,
  differential,
  dumps,
  Exhausted,
  generator,
  instant,
  list,
  loaded,
  str,
  teed,
  timing,
} from "./gh-harness.process.test.ts";
import type { Extra, Fn, Gen } from "./gh-harness.process.test.ts";

const PYTHON = String.raw`
import shlex

class Pages:
    def __init__(self, pages): self.pages, self.cursors = list(pages), []
    def __call__(self, cursor=None):
        self.cursors.append(cursor)
        return json.loads(self.pages.pop(0))

def queue_status(s):
    pages = Pages(s["pages"])
    status = landing._queue_status(json.loads(s["pull_json"]), json.loads(s["request_json"]), pages,
                                   require_commits=s["require"])
    return [status, pages.cursors]

def landing_state(s):
    seen = []
    state = landing.github_landing_state(s["target"], retry_removed=s.get("retry"), timeout=s.get("timeout"),
                                         deadline=s.get("deadline"),
                                         on_retry_removed=seen.append if s["callback"] else None)
    return [state[2], seen, state]

def queue_recovery(s):  # orch_landing_preflight's recovery command, after github_queue returned None
    query, branch = landing.GITHUB_QUEUE_QUERY, s["branch"]
    host, owner, name = s["repo"].split("/")
    return shlex.join(("gh", "api", "--hostname", host, "graphql", "-f", f"query={query}", "-f", f"owner={owner}",
                       "-f", f"name={name}", "-f", f"branch={branch}"))

fallback_marks = lambda status: ["checks_error" in status, "checks_guidance" in status, status]

FNS.update({
    "_queue_status": queue_status,
    "_github_status": lambda s: fallback_marks(landing._github_status(
        s["host"], s["slug"], s["number"], json.loads(s["request_json"]), allow_status_fallback=s["fallback"],
        policy_ref=s.get("policy"), timeout=s.get("timeout"), deadline=s.get("deadline"))),
    "github_landing_state": landing_state,
    "github_queue": lambda s: landing.github_queue(types.SimpleNamespace(repo=s["repo"]), s["branch"],
                                                   deadline=s.get("deadline")),
    "queue_recovery": queue_recovery,
    "_status_blob_meta": lambda s: landing._status_blob_meta(json.loads(s["pull_json"])),
})
`;

const dict = (value: PyJson): PyObject => {
  assert.ok(isDict(value));
  return value;
};
const item = (s: PyObject) => ({ repo: str(get(s, "repo")), itemId: "7" });
const FNS = new Map<string, Fn>([
  [
    "_queue_status",
    (s) => {
      const pages = list(get(s, "pages")).map(str);
      const cursors: PyJson[] = [];
      const next = (cursor: PyJson) => {
        cursors.push(cursor);
        const page = pages.shift();
        if (page === undefined) throw new Exhausted("pop from empty list");
        return pyJsonLoads(page);
      };
      const request = dict(loaded(s, "request_json"));
      const require = get(s, "require") === true;
      return [queueStatus(loaded(s, "pull_json"), request, next, require), cursors];
    },
  ],
  [
    "_github_status",
    (s, ctx) => {
      const [policy, request] = [get(s, "policy"), dict(loaded(s, "request_json"))];
      const text = (key: string) => str(get(s, key));
      const status = githubStatus(ctx, text("host"), text("slug"), text("number"), request, {
        ...timing(s),
        allowStatusFallback: get(s, "fallback") === true,
        policyRef: typeof policy === "string" ? policy : null,
      });
      return [status.has("checks_error"), status.has("checks_guidance"), status];
    },
  ],
  [
    "github_landing_state",
    (s, ctx) => {
      const seen: PyJson[] = [];
      const state = githubLandingState(ctx, str(get(s, "target")), {
        ...timing(s),
        retryRemoved: get(s, "retry") ?? null,
        onRetryRemoved: get(s, "callback") === true ? (id) => seen.push(id) : undefined,
      });
      return [state[2], seen, state];
    },
  ],
  [
    "github_queue",
    (s, ctx) => githubQueue(ctx, item(s), str(get(s, "branch")), instant(get(s, "deadline"))),
  ],
  ["queue_recovery", (s) => queueRecovery(item(s), str(get(s, "branch")))],
  ["_status_blob_meta", (s) => statusBlobMeta(loaded(s, "pull_json"))],
]);
const EXTRA: Extra = { python: PYTHON, fns: FNS };

const f = (value: number) => new PyFloat(value);
const NAN = f(Number.NaN);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "e".repeat(40);
const SHA = "a".repeat(64);
const textOf = (value: PyJson | undefined): string => (typeof value === "string" ? value : "");

/** A recorded call's GraphQL variables, by name. */
function variablesOf(argv: readonly string[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (let at = 8; at < argv.length; at += 2) {
    const pair = argv[at] ?? "";
    vars.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
  }
  return vars;
}

/** The pull request a recorded call's stdout carries, if it reads as one. */
function recordedPull(stdout: PyJson | undefined): PyObject | undefined {
  try {
    let found: PyJson | undefined = pyJsonLoads(textOf(stdout));
    for (const key of ["data", "repository", "pullRequest"]) found = get(dict(found ?? null), key);
    return isDict(found) ? found : undefined;
  } catch {
    return undefined;
  }
}

/** The `_github_status` and `_queue_status` ops a recorded snapshot replays, per request. */
function statusOps(spec: Record<string, unknown>, pull: PyObject | undefined): unknown[] {
  const [head, base] = [pull?.get("headRefOid") ?? null, pull?.get("baseRefName") ?? null];
  return [false, true].flatMap((admitted) => {
    const enqueued = "2026-01-02T00:00:00Z";
    const request = {
      expected_head: head,
      expected_base_ref: base,
      admitted,
      enqueued_at: enqueued,
    };
    const request_json = dumps(request);
    const ops: unknown[] = [false, true].map((fallback) => [
      "_github_status",
      { ...spec, request_json, fallback },
    ]);
    const queue = { request_json, pages: [dumps(pull)], require: true };
    if (pull) ops.push(["_queue_status", { pull_json: dumps(pull), ...queue }]);
    return ops;
  });
}

/** The ops one recorded snapshot, landing state or merge queue call replays. */
function replayStatus(call: PyObject): unknown[] {
  const argv = list(get(call, "argv")).map(str);
  const [text = "", vars] = [argv[6], variablesOf(argv)];
  const outcome = dict(get(call, "outcome") ?? null);
  const [stdout, stderr] = [get(outcome, "stdout"), get(outcome, "stderr")];
  const run = outcome.has("timeout")
    ? Object.fromEntries(outcome)
    : { exit: get(outcome, "exit"), out: b64(textOf(stdout)), err: b64(textOf(stderr)) };
  const [host = "", owner, name] = [argv[3], vars.get("owner"), vars.get("name")];
  const timeout = get(call, "timeout") ?? null;
  if (text.includes("mergeQueue(branch")) {
    const spec = { repo: `${host}/${owner}/${name}`, branch: vars.get("branch") };
    return [
      ["github_queue", { ...spec, runs: [run] }],
      ["queue_recovery", spec],
    ];
  }
  const pull = recordedPull(stdout);
  if (text.includes("merged closed mergeQueueEntry")) {
    const target = `${host}/${owner}/${name}#${vars.get("number")}`;
    const timeline = pull?.get("timelineItems");
    const last = list(isDict(timeline) ? timeline.get("nodes") : null).at(-1);
    return [null, isDict(last) ? (last.get("id") ?? null) : null].map((retry) => [
      "github_landing_state",
      { target, retry, callback: true, timeout, runs: [run, run] },
    ]);
  }
  if (!text.includes("mergeStateStatus")) return [];
  const policy = vars.get("baseRefQual")?.slice("refs/heads/".length);
  const spec = { host, slug: `${owner}/${name}`, number: vars.get("number"), timeout };
  return statusOps(
    { ...spec, ...(policy === undefined ? {} : { policy }), runs: [run, run, run] },
    pull,
  );
}

const BASES = ["main", "main", "main", "dev", null];
const CURSORS = ["c1", "c2", "c1", "c3", NAN, NAN, "", null, 0, true, f(1.5), ["c"]];
const TIMES = ["2026-01-01T00:00:00Z", "2026-03-01T00:00:00Z", "2025-12-31T23:59:59Z", 5, null];
const REASONS = ["MERGE_CONFLICT", "CI failed", "", null, 0, ["x"]];
const STATES = ["BLOCKED", "BLOCKED", "CLEAN", null, "", 5, "two\nlines\u001b[31m"];
const CONCLUSIONS = ["SUCCESS", "SUCCESS", "FAILURE", "PENDING", null, "", "TIMED_OUT", "NEUTRAL"];
// [deadline, clock]: none (most ops), 1 s left, none left, 15 s left and then past.
const NONE = Array.from({ length: 6 }, () => []);
// Snapshots that are not dicts: Python's `in` reads list items and substrings before subscripting.
const SHAPES = [[], "", "x", [NAN, 1], ["_base_tip_oid"], "a_linked_issues", null, 5, true, f(1.5)];
const DEADLINES = [...NONE, [f(100), [f(99)]], [f(100), [f(100)]], [f(100), [f(85), f(101)]]];

function checkNode(gen: Gen): unknown {
  if (gen.next() < 0.03) return gen.pick(["x", null, {}, { name: "" }]);
  const required = gen.pick([true, true, false, null]);
  const node: Record<string, unknown> =
    gen.next() < 0.7
      ? { name: gen.pick(["CI", "lint", "CI", "docs"]), conclusion: gen.pick(CONCLUSIONS) }
      : {
          context: gen.pick(["ci/a", "ci/b"]),
          state: gen.pick(["SUCCESS", "PENDING", "ERROR", "EXPECTED"]),
        };
  if (gen.next() < 0.93) node["isRequired"] = required;
  return node;
}

/** A check rollup on `head`, one page of contexts; `next` pins `hasNextPage`. */
function commitsOf(gen: Gen, head: unknown, next: boolean): unknown {
  const roll = gen.next();
  if (roll < 0.03) return gen.pick([null, {}, { nodes: [] }, { nodes: [{ commit: null }] }]);
  const page: Record<string, unknown> = { hasNextPage: gen.next() < 0.03 ? "yes" : next };
  if (gen.next() < 0.95) page["endCursor"] = gen.pick(CURSORS);
  const contexts = {
    nodes: Array.from({ length: Math.floor(gen.next() * 4) }, () => checkNode(gen)),
    ...(gen.next() < 0.03 ? {} : { pageInfo: page }),
  };
  const rollup = roll < 0.07 ? null : roll < 0.09 ? { contexts: null } : { contexts };
  const oid = roll < 0.12 ? OTHER : head;
  return { nodes: [{ commit: { oid, statusCheckRollup: rollup } }] };
}

function entryOf(gen: Gen): unknown {
  if (gen.next() < 0.88) return null;
  return gen.pick([
    { id: "E", enqueuedAt: "2026-01-01T00:00:00Z" },
    { id: "E" },
    "x",
    [1],
    true,
    {},
  ]);
}

function timelineOf(gen: Gen): unknown {
  const roll = gen.next();
  if (roll < 0.04) return gen.pick([{ nodes: { a: 1 } }, { nodes: "x" }, { nodes: 5 }, {}, null]);
  if (roll < 0.25) return { nodes: [] };
  const event: Record<string, unknown> = {};
  if (gen.next() < 0.95) event["createdAt"] = gen.pick(TIMES);
  if (gen.next() < 0.95) event["reason"] = gen.pick(REASONS);
  return { nodes: gen.next() < 0.05 ? [{}, "x"] : [event] };
}

/** The meta a policy snapshot adds; absent half the time, and sometimes partial. */
function metaOf(gen: Gen): Record<string, unknown> {
  if (gen.next() < 0.5) return {};
  const meta: Record<string, unknown> = {};
  if (gen.next() < 0.9) {
    meta["_policy_blob_present"] = gen.pick([true, true, true, false]);
    if (gen.next() < 0.95)
      meta["_policy_blob_oid"] = gen.pick([SHA, SHA, SHA, null, "b".repeat(63), NAN]);
  }
  if (gen.next() < 0.9) meta["_base_tip_oid"] = gen.pick([OTHER, OTHER, null, NAN]);
  if (gen.next() < 0.8) meta["_linked_issues"] = gen.pick([["github.com/o/r#1"], [], [NAN]]);
  return meta;
}

/** A status snapshot's pull request with `meta`; `next` pins its rollup's `hasNextPage`. */
function statusPull(gen: Gen, head: unknown, meta: Record<string, unknown>, next: boolean) {
  const pull: Record<string, unknown> = { ...meta };
  if (gen.next() < 0.98) pull["headRefOid"] = head;
  if (gen.next() < 0.98) pull["baseRefName"] = gen.next() < 0.96 ? "main" : gen.pick(BASES);
  const merged = gen.next() < 0.08;
  if (gen.next() < 0.98)
    pull["merged"] = merged ? gen.pick([true, 1, "y"]) : gen.pick([false, false, 0, null]);
  if (merged || gen.next() < 0.5)
    pull["mergeCommit"] = gen.pick([{ oid: OTHER }, { oid: OTHER }, null, {}]);
  if (gen.next() < 0.98) pull["mergeQueueEntry"] = entryOf(gen);
  if (gen.next() < 0.97) pull["mergeStateStatus"] = gen.pick(STATES);
  if (gen.next() < 0.97) pull["timelineItems"] = timelineOf(gen);
  if (gen.next() < 0.97) pull["commits"] = commitsOf(gen, head, next);
  return pull;
}

/** The pages after `pull`: the same range and meta mostly, else a moved one. */
function laterPulls(gen: Gen, head: unknown, meta: Record<string, unknown>): unknown[] {
  const count = Math.floor(gen.next() * 3);
  return Array.from({ length: count }, (_, index) => {
    const moved = gen.next() < 0.08 ? gen.pick([OTHER, HEAD.toUpperCase(), NAN]) : head;
    const shifted = gen.next() < 0.08 ? metaOf(gen) : meta;
    return statusPull(gen, moved, shifted, index < count - 1 && gen.next() < 0.5);
  });
}

function requestOfGen(gen: Gen, head: unknown): string {
  const request: Record<string, unknown> = {};
  if (gen.next() < 0.98)
    request["expected_head"] = gen.next() < 0.9 ? head : gen.pick([OTHER, NAN, null]);
  if (gen.next() < 0.98)
    request["expected_base_ref"] = gen.next() < 0.92 ? "main" : gen.pick(BASES);
  if (gen.next() < 0.98) request["admitted"] = gen.pick([false, false, true, true, 0, 1, ""]);
  const admitted = gen.maybe(0.8, () => gen.pick([...TIMES, "2026-02-01T00:00:00Z"]));
  if (admitted !== undefined) request["enqueued_at"] = admitted;
  return dumps(request);
}

/** A run's outcome: mostly the body, else a failure; only a timed op can time out. */
function runOf(gen: Gen, body: string, timed: boolean): unknown {
  const roll = gen.next();
  if (roll < 0.02 && timed) return { timeout: true };
  if (roll < 0.04) return { oserror: gen.pick(["ENOENT", "EACCES"]) };
  if (roll < 0.08) return { exit: 1, out: b64(body), err: b64("gh: Bad credentials (HTTP 401)\n") };
  if (roll < 0.09) return { exit: 0, out: b64(Uint8Array.from([0x7b, 0xff])), err: "" };
  if (roll < 0.1)
    return { exit: 0, out: b64(gen.pick(["{", "[]", '{"data":1,"data":2}'])), err: "" };
  if (roll < 0.14) {
    const message = gen.pick(["Not allowed", "two\nlines", 5]);
    return { exit: 0, out: b64(dumps({ errors: [{ message }], data: null })), err: "" };
  }
  return { exit: 0, out: b64(body), err: "" };
}

const snapshotBody = (pull: unknown, policy: boolean) => {
  const blobs = policy
    ? {
        orchestrationBlob: { __typename: "Blob", oid: HEAD },
        agentsBlob: null,
        baseRef: { target: { oid: OTHER } },
      }
    : {};
  return dumps({ data: { repository: { ...blobs, pullRequest: pull } } });
};

/** A landing state page: a range, a timeline event and closing references. */
function landingBody(gen: Gen, head: unknown, last: boolean): string {
  const pull: Record<string, unknown> = {
    headRefOid:
      gen.next() < 0.06 ? gen.pick([OTHER, HEAD.toUpperCase(), "f".repeat(64), 5, null]) : head,
    baseRefName: gen.next() < 0.05 ? gen.pick(["", null, NAN, ["x"], "dev"]) : "main",
    merged: gen.next() < 0.08,
    closed: gen.next() < 0.06,
    mergeQueueEntry: gen.next() < 0.1 ? { id: "E" } : null,
  };
  const event = gen.pick([
    { __typename: "RemovedFromMergeQueueEvent", id: "R1", reason: "CI" },
    { __typename: "RemovedFromMergeQueueEvent", id: gen.pick(["R2", null, NAN]), reason: "x" },
    { __typename: "AddedToMergeQueueEvent" },
    "x",
  ]);
  const nodes =
    gen.next() < 0.04 ? gen.pick(["x", { a: 1 }, null]) : gen.next() < 0.3 ? [] : [event];
  if (gen.next() < 0.97) pull["timelineItems"] = gen.next() < 0.02 ? null : { nodes };
  const references = Array.from({ length: Math.floor(gen.next() * 3) }, () => ({
    number: gen.pick([1, 2, 3, true]),
    repository: { nameWithOwner: gen.pick(["o/r", "team/example", 7]) },
  }));
  const page: Record<string, unknown> = { hasNextPage: gen.next() < 0.03 ? null : !last };
  if (gen.next() < 0.95) page["endCursor"] = gen.pick(CURSORS);
  const links =
    gen.next() < 0.04
      ? gen.pick([null, "x", { nodes: [] }])
      : { nodes: references, pageInfo: page };
  if (gen.next() < 0.98) pull["closingIssuesReferences"] = links;
  return dumps({ data: { repository: { pullRequest: pull } } });
}

/** One seed's ops: a queue status, a GitHub status, a landing state, a queue read and its retry. */
function generatedOps(seed: number): unknown[] {
  const gen = generator(seed);
  const [deadline, clock] = gen.pick(DEADLINES);
  const timed = {
    timeout: gen.pick([null, null, 15, f(0.5)]),
    ...(deadline ? { deadline, clock } : {}),
  };
  const isTimed = timed.timeout !== null || deadline !== undefined;
  const head = gen.next() < 0.9 ? HEAD : gen.pick([OTHER, NAN, OTHER, NAN, ["x"]]);
  const meta = metaOf(gen);
  const first = statusPull(gen, head, meta, gen.next() < 0.5);
  const queue = {
    pull_json: dumps(gen.next() < 0.02 ? gen.pick([null, [], "x"]) : first),
    request_json: requestOfGen(gen, head),
    pages: laterPulls(gen, head, meta).map(dumps),
    require: gen.next() < 0.8,
  };
  const policy = gen.pick([undefined, undefined, "main"]);
  // GitHub sends no meta keys; a policy snapshot adds its own.
  const raw = policy === undefined ? meta : {};
  const pulls = [statusPull(gen, head, raw, gen.next() < 0.5), ...laterPulls(gen, head, raw)];
  const status = {
    host: gen.pick(["github.com", "forge.example"]),
    slug: "o/r",
    number: gen.pick(["7", "12"]),
    request_json: requestOfGen(gen, head),
    fallback: gen.next() < 0.6,
    ...(policy === undefined ? {} : { policy }),
    ...timed,
    runs: [...pulls, statusPull(gen, head, {}, false)].map((pull) =>
      runOf(gen, snapshotBody(pull, policy !== undefined), isTimed),
    ),
  };
  const pages = 1 + Math.floor(gen.next() * 3);
  const target =
    gen.next() < 0.95 ? "github.com/o/r#7" : gen.pick(["o/r#7", "github.com/o/r#0", "h_x/o/r#1"]);
  const landing = {
    target,
    retry: gen.pick([null, null, "R1", "R1", "", NAN]),
    callback: gen.next() < 0.7,
    ...timed,
    runs: Array.from({ length: pages }, (_, index) =>
      runOf(gen, landingBody(gen, HEAD, index === pages - 1), isTimed),
    ),
  };
  const repo =
    gen.next() < 0.97
      ? gen.pick(["github.com/o/r", "forge.example/team/example"])
      : gen.pick(["o/r", "a/b/c/d"]);
  const branch = gen.pick(["main", "main", "release/week#12+%", "it's", "\u00e9", "a\u0000b"]);
  const mergeQueue = gen.pick([
    { id: "Q" },
    { id: "Q" },
    null,
    null,
    {},
    { id: "" },
    { id: 5 },
    "x",
    [],
    false,
  ]);
  const body =
    gen.next() < 0.05
      ? dumps({ data: { repository: null } })
      : dumps({ data: { repository: { mergeQueue } } });
  return [
    ["_queue_status", queue],
    ["_github_status", status],
    ["github_landing_state", landing],
    ["github_queue", { repo, branch, ...timed, runs: [runOf(gen, body, isTimed)] }],
    ["queue_recovery", { repo, branch }],
    ["_status_blob_meta", { pull_json: dumps(gen.pick([...SHAPES, first, meta])) }],
  ];
}

void test("recorded snapshot, landing state and queue calls match the Python oracle", () => {
  const recorded = teed.flatMap(replayStatus);
  const { reached } = differential(recorded, [], EXTRA);
  const plain = '_github_status ["ok",["l",[["b",false],["b",false],["d",[["status",["s","';
  reached(`${plain}not admitted`, 30);
  reached(`${plain}removed`, 30);
  reached('_github_status ["ok",["l",[["b",true],["b",false]', 4);
  reached('_queue_status ["ok"', 60);
  reached('github_landing_state ["ok",["l",[["s","open"]', 9);
  reached('github_landing_state ["ok",["l",[["s","removed"]', 2);
  reached('github_queue ["ok",["b",true]', 2);
  reached('github_queue ["ok",["b",false]', 2);
  reached('github_queue ["ok",["n"]', 1);
  reached('queue_recovery ["ok",["s"', 5);
});

void test("generated status, landing state and queue responses match the Python oracle", () => {
  const generated = fc.sample(fc.integer(), { numRuns: 700, seed: 617_83 }).flatMap(generatedOps);
  const { deferred, reached } = differential([], generated, EXTRA);
  assert.ok(generated.length >= 3000, `${generated.length} generated ops`);
  assert.ok(deferred < generated.length * 0.05, `${deferred} of ${generated.length} deferred`);
  const plainStatus = '_github_status ["ok",["l",[["b",false],["b",false],["d",[["status",["s","';
  for (const status of ["not admitted", "removed", "merged", "pending"]) {
    reached(`_queue_status ["ok",["l",[["d",[["status",["s","${status}"]]`, 10);
    reached(`${plainStatus}${status}`, 5);
  }
  for (const cls of [
    "ValueError",
    "LandingRetry",
    "UnknownRequiredChecks",
    "KeyError",
    "TypeError",
  ])
    reached(`_queue_status ["raise","${cls}"`, 5);
  reached('_queue_status ["raise","AttributeError"', 3);
  reached('_queue_status ["raise","IndexError"', 3);
  for (const cls of ["ValueError", "OSError", "CalledProcessError", "KeyError"])
    reached(`_github_status ["raise","${cls}"`, 3);
  reached('_github_status ["ok",["l",[["b",true],["b",false]', 20);
  reached('_github_status ["ok",["l",[["b",true],["b",true]', 3);
  const landing = 'github_landing_state ["raise","ValueError","';
  for (const text of [
    "check GitHub access",
    "GitHub supplied an invalid",
    "GitHub returned invalid timelineItems",
    "GitHub returned incomplete closing",
    "GitHub returned an invalid closing",
    "PR range changed",
    "pass a GitHub target",
  ])
    reached(`${landing}${text}`, 3);
  for (const status of ["open", "merged", "queued", "closed", "removed"])
    reached(`github_landing_state ["ok",["l",[["s","${status}"]`, 10);
  for (const shape of ['["b",true]', '["b",false]', '["n"]'])
    reached(`github_queue ["ok",${shape}`, 30);
  reached('queue_recovery ["ok",["s"', 600);
  reached('_status_blob_meta ["ok",["d",[]]', 100);
  reached('_status_blob_meta ["ok",["d",[[', 30);
  reached('_status_blob_meta ["raise","TypeError"', 100);
});
