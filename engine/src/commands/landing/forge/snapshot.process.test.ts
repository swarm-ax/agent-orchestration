// Differential test of the status snapshot reads against the Python oracle (cases.md F4.1-F4.9,
// F5, Q15). The corpus is every snapshot and closing reference call orch_landing's tests make
// (teed from their gh doubles), replayed through `_status_snapshot`, `github_closing_issues`,
// `_check_contexts` and the blob readers, and seeded generated responses: each shape GitHub may
// omit or garble, closing reference pages and cursors, GraphQL errors and failed runs.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { get, isDict, PyFloat, pyJsonLoads } from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";
import { b64, differential, dumps, generator, teed } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

const f = (value: number) => new PyFloat(value);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OTHER = "e".repeat(40);
const CLOSING = "closingIssuesReferences(first:100, after:$cursor)";

const textOf = (value: PyJson | undefined): string => (typeof value === "string" ? value : "");

/** The data GitHub returned in a recorded call's stdout, if it reads as JSON. */
function data(stdout: PyJson | undefined): PyObject | undefined {
  try {
    const parsed = pyJsonLoads(textOf(stdout));
    const found = isDict(parsed) ? get(parsed, "data") : undefined;
    return isDict(found) ? found : undefined;
  } catch {
    return undefined;
  }
}

const closingBody = (head: unknown, base: unknown, references: unknown): string =>
  dumps({
    data: {
      repository: {
        pullRequest: { headRefOid: head, baseRefName: base, closingIssuesReferences: references },
      },
    },
  });
const lastPage = (head: PyJson, base: PyJson) => ({
  exit: 0,
  out: b64(
    closingBody(head, base, {
      nodes: [{ number: 3, repository: { nameWithOwner: "team/example" } }],
      pageInfo: { hasNextPage: false, endCursor: null },
    }),
  ),
  err: "",
});

/** A recorded call's GraphQL variables, by name. */
function variablesOf(argv: readonly string[]): Map<string, string> {
  const vars = new Map<string, string>();
  for (let at = 8; at < argv.length; at += 2) {
    const pair = argv[at] ?? "";
    vars.set(pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1));
  }
  return vars;
}

/** A recorded outcome as the run both fakes replay. */
function replayedRun(outcome: PyObject): unknown {
  if (outcome.has("timeout")) return Object.fromEntries(outcome);
  const [stdout, stderr] = [get(outcome, "stdout"), get(outcome, "stderr")];
  return { exit: get(outcome, "exit"), out: b64(textOf(stdout)), err: b64(textOf(stderr)) };
}

/** The ops one recorded snapshot or closing reference call replays. */
function replaySnapshot(call: PyObject): unknown[] {
  const argv = (get(call, "argv") as readonly string[] | undefined) ?? [];
  const text = argv[6] ?? "";
  const isSnapshot = text.includes("mergeStateStatus");
  if (!isSnapshot && !text.includes(CLOSING)) return [];
  const vars = variablesOf(argv);
  const outcome = get(call, "outcome");
  assert.ok(isDict(outcome));
  const repo = get(data(get(outcome, "stdout")) ?? new Map(), "repository");
  const pull = isDict(repo) ? get(repo, "pullRequest") : undefined;
  const [head = null, base = null] = isDict(pull)
    ? [get(pull, "headRefOid"), get(pull, "baseRefName")]
    : [];
  const host = argv[3];
  const [owner, name, number] = [vars.get("owner"), vars.get("name"), vars.get("number")];
  const timing = { timeout: get(call, "timeout") ?? null };
  const runs = [replayedRun(outcome), lastPage(head, base)];
  if (!isSnapshot) {
    const target = `${host}/${owner}/${name}#${number}`;
    return [head, OTHER].map((expected) => [
      "github_closing_issues",
      { target, head: expected, base, ...timing, runs },
    ]);
  }
  const policy = vars.get("baseRefQual")?.slice("refs/heads/".length);
  const spec = {
    host,
    slug: `${owner}/${name}`,
    number,
    ...(vars.has("cursor") ? { cursor: vars.get("cursor") } : {}),
    checks: text.includes("commits(last:1)"),
    ...(policy === undefined ? {} : { policy }),
    ...timing,
    runs,
  };
  const ops: unknown[] = [["_status_snapshot", spec]];
  if (pull !== undefined) ops.push(["_check_contexts", { pull_json: dumps(pull) }]);
  if (repo !== undefined)
    for (const fn of ["policy_blob_oid_from_graphql", "base_tip_oid_from_graphql"])
      ops.push([fn, { repo_json: dumps(repo) }]);
  return ops;
}

const HOSTS = ["github.com", "github.com", "forge.example", "ghe.example:8443"];
const HEADS = [HEAD, HEAD, HEAD, HEAD, HEAD.toUpperCase(), OTHER, true, 1, null];
const BASES = ["main", "main", "main", "dev", null];
const OIDS = [
  HEAD,
  HEAD.toUpperCase(),
  "f".repeat(64),
  "a".repeat(39),
  "a".repeat(41),
  "g".repeat(40),
];
const BAD_OIDS = ["", 5, null, "\u212a".repeat(40), `${HEAD.slice(0, 39)}\u0130`];
const SCALAR_CURSORS = ["MTc", "", null, 0, true, f(1.5)];
const CURSORS = ["c1", "c2", "c1", ...SCALAR_CURSORS, ["c"], { c: 1 }];
const NAMES = ["o/r", "a/b", "team/example", "\u00e9/x", "o/r"];
const NUMBERS = [3, 9, 12, 3, true, f(7), null];
// [deadline, clock]: none, 1 s left, none left, 15 s left and then past.
const DEADLINES = [[], [], [], [f(100), [f(99)]], [f(100), [f(100)]], [f(100), [f(85), f(101)]]];

function issueNode(gen: Gen): unknown {
  const roll = gen.next();
  if (roll < 0.04) return gen.pick([5, "x", null, { number: 1 }, { repository: null, number: 1 }]);
  const named =
    roll < 0.05
      ? gen.pick([7, null, { a: 1 }, "\u{1f600}/x"])
      : roll < 0.06
        ? "\uffff/x"
        : gen.pick(NAMES);
  return { number: gen.pick(NUMBERS), repository: { nameWithOwner: named } };
}

/** One page of closing references; `last` pins `hasNextPage`, else it is drawn. */
function links(gen: Gen, last?: boolean): unknown {
  if (gen.next() < 0.06)
    return gen.pick([null, "x", {}, { nodes: "x" }, { nodes: [], pageInfo: [] }]);
  const nodes =
    gen.next() < 0.04
      ? gen.pick(["x", null, { k: 1 }])
      : Array.from({ length: Math.floor(gen.next() * 4) }, () => issueNode(gen));
  const next = last === undefined ? gen.pick([false, false, true, true, "true", null]) : !last;
  const page: Record<string, unknown> = { hasNextPage: next };
  const cursor = gen.maybe(0.9, () => gen.pick(CURSORS));
  if (cursor !== undefined) page["endCursor"] = cursor;
  return { nodes, ...(gen.next() < 0.03 ? {} : { pageInfo: page }) };
}

/** A run's outcome: mostly the body, else a failure; only a timed op can time out. */
function runOf(gen: Gen, body: string, timed: boolean): unknown {
  const roll = gen.next();
  if (roll < 0.03 && timed) return { timeout: true };
  if (roll < 0.05) return { oserror: gen.pick(["ENOENT", "EACCES"]) };
  if (roll < 0.09) return { exit: 1, out: b64(body), err: b64("gh: Bad credentials (HTTP 401)\n") };
  if (roll < 0.11) return { exit: 0, out: b64(Uint8Array.from([0x7b, 0xff])), err: "" };
  if (roll < 0.12)
    return { exit: 0, out: b64(gen.pick(["{", "[]", '{"data":1,"data":2}', "{}"])), err: "" };
  if (roll < 0.18) {
    const message = gen.pick(["Not allowed", "Not allowed", "two\nlines", 5, ""]);
    return { exit: 0, out: b64(dumps({ errors: [{ message }], data: null })), err: "" };
  }
  return { exit: 0, out: b64(body), err: "" };
}

/** Up to three more closing pages, the last one terminal unless the cursor draw breaks it. */
function closingPages(gen: Gen, timed: boolean): unknown[] {
  const count = 1 + Math.floor(gen.next() * 3);
  return Array.from({ length: count }, (_, index) => {
    const head = gen.next() < 0.06 ? OTHER : HEAD;
    const base = gen.next() < 0.03 ? "dev" : "main";
    return runOf(gen, closingBody(head, base, links(gen, index === count - 1)), timed);
  });
}

const times = (count: number, value: unknown): unknown[] =>
  Array.from({ length: count }, () => value);

function blob(gen: Gen): unknown {
  const oid = gen.next() < 0.15 ? gen.pick(BAD_OIDS) : gen.pick(OIDS);
  return gen.pick([
    null,
    null,
    "x",
    {},
    { __typename: "Tree", oid },
    { __typename: "Blob" },
    ...times(5, { __typename: "Blob", oid }),
  ]);
}

function repoOf(gen: Gen): Record<string, unknown> {
  const repo: Record<string, unknown> = {};
  for (const key of ["orchestrationBlob", "agentsBlob"]) {
    const entry = gen.maybe(0.93, () => blob(gen));
    if (entry !== undefined) repo[key] = entry;
  }
  const oid = gen.next() < 0.2 ? gen.pick(BAD_OIDS) : gen.pick(OIDS);
  const ref = gen.maybe(0.9, () =>
    gen.pick([null, "x", {}, { target: null }, { target: {} }, ...times(4, { target: { oid } })]),
  );
  if (ref !== undefined) repo["baseRef"] = ref;
  return repo;
}

function commitsOf(gen: Gen, head: unknown): unknown {
  const rollup = gen.pick([
    null,
    null,
    [],
    {},
    { contexts: null },
    { contexts: { nodes: {} } },
    { contexts: { nodes: [] } },
    { contexts: { nodes: [{ name: "CI" }] } },
    { contexts: [] },
    "x",
  ]);
  const commit: Record<string, unknown> = {};
  const oid = gen.maybe(0.94, () => (gen.next() < 0.85 ? head : gen.pick(HEADS)));
  if (oid !== undefined) commit["oid"] = oid;
  if (gen.next() < 0.93) commit["statusCheckRollup"] = rollup;
  const last =
    gen.next() < 0.06 ? gen.pick(["x", null, {}, { commit: null }, { commit: "x" }]) : { commit };
  const nodes = gen.next() < 0.3 ? [{ commit: { oid: OTHER } }, last] : [last];
  return gen.next() < 0.07 ? gen.pick([null, "x", {}, { nodes: "x" }, { nodes: [] }]) : { nodes };
}

/** A pull request object; `checks` adds the rollup and `policy` the closing references. */
function pullOf(gen: Gen, checks: boolean, policy: boolean): unknown {
  if (gen.next() < 0.03) return gen.pick([null, [], "x"]);
  const head = gen.pick(HEADS);
  const pull: Record<string, unknown> = { merged: false, mergeStateStatus: "BLOCKED" };
  if (gen.next() < 0.97) pull["headRefOid"] = head;
  if (gen.next() < 0.97) pull["baseRefName"] = gen.pick(BASES);
  if (policy && gen.next() < 0.95) pull["closingIssuesReferences"] = links(gen);
  if (checks && gen.next() < 0.95) pull["commits"] = commitsOf(gen, head);
  return pull;
}

function snapshotBody(gen: Gen, checks: boolean, policy: boolean): string {
  const roll = gen.next();
  if (roll < 0.03)
    return dumps(gen.pick([{ data: null }, { data: {} }, { data: { repository: null } }]));
  const repo = policy ? repoOf(gen) : {};
  if (roll >= 0.05) repo["pullRequest"] = pullOf(gen, checks, policy);
  return dumps({ data: { repository: repo } });
}

/** One seed's ops: a snapshot, a closing reference read, a rollup and two blob reads. */
function generatedOps(seed: number): unknown[] {
  const gen = generator(seed);
  const [deadline, clock] = gen.pick(DEADLINES);
  const timing = {
    timeout: gen.pick([null, null, 15, f(0.5)]),
    ...(deadline ? { deadline, clock } : {}),
  };
  const timed = timing.timeout !== null || deadline !== undefined;
  const checks = gen.next() < 0.5;
  const policy = gen.pick([undefined, "main", "main", "main", "", "release/x"]);
  const slug = gen.next() < 0.01 ? gen.pick(["o", "o/r/x"]) : gen.pick(["o/r", "team/example"]);
  const number =
    gen.next() < 0.03 ? gen.pick(["07", "x", "99999999999999999"]) : gen.pick(["7", "12"]);
  const cursor = gen.maybe(0.3, () => gen.pick(SCALAR_CURSORS));
  const snapshot = {
    host: gen.pick(HOSTS),
    slug,
    number,
    ...(cursor === undefined ? {} : { cursor }),
    checks,
    ...(policy === undefined ? {} : { policy }),
    ...timing,
    runs: [
      runOf(gen, snapshotBody(gen, checks, policy !== undefined && policy !== ""), timed),
      ...closingPages(gen, timed),
    ],
  };
  const targets = [
    "github.com/o/r#7",
    "forge.example/team/example#12",
    "github.com/o/r#0",
    "o/r#7",
    "ghe.example:8443/o/r#7",
    "h_x/o/r#1",
  ];
  const closing = {
    target: gen.next() < 0.9 ? targets[Math.floor(gen.next() * 2)] : gen.pick(targets),
    head: gen.next() < 0.9 ? HEAD : gen.pick(HEADS),
    base: gen.next() < 0.95 ? "main" : gen.pick(BASES),
    ...timing,
    runs: closingPages(gen, timed),
  };
  const checked = pullOf(gen, true, false);
  return [
    ["_status_snapshot", snapshot],
    ["github_closing_issues", closing],
    ["_check_contexts", { pull_json: dumps(checked) }],
    [
      "policy_blob_oid_from_graphql",
      { repo_json: dumps(gen.next() < 0.04 ? gen.pick([[], "x", null]) : repoOf(gen)) },
    ],
    [
      "base_tip_oid_from_graphql",
      { repo_json: dumps(gen.next() < 0.04 ? gen.pick([[], "x", null]) : repoOf(gen)) },
    ],
  ];
}

void test("recorded snapshot and closing reference calls match the Python oracle", () => {
  const recorded = teed.flatMap(replaySnapshot);
  const { reached } = differential(recorded, []);
  reached('_status_snapshot ["ok",["d"', 60);
  reached('_status_snapshot ["raise","TimeoutExpired"', 1);
  reached('github_closing_issues ["ok",["l"', 15);
  reached('github_closing_issues ["raise","LandingRetry"', 15);
  reached('_check_contexts ["ok",["d"', 50);
  reached('policy_blob_oid_from_graphql ["ok",["l",[["b",true],["s"', 40);
  reached('base_tip_oid_from_graphql ["ok",["s"', 40);
});

void test("generated snapshot responses match the Python oracle", () => {
  const generated = fc.sample(fc.integer(), { numRuns: 800, seed: 617_82 }).flatMap(generatedOps);
  const { deferred, reached } = differential([], generated);
  assert.ok(generated.length >= 3000, `${generated.length} generated ops`);
  assert.ok(deferred < generated.length * 0.05, `${deferred} of ${generated.length} deferred`);
  const snapshotRaises = ["KeyError", "TypeError", "AttributeError", "ValueError", "LandingRetry"];
  for (const cls of [
    ...snapshotRaises,
    "_GraphQLRejection",
    "QueueOutcomeUnknown",
    "OSError",
    "CalledProcessError",
    "TimeoutExpired",
  ])
    reached(`_status_snapshot ["raise","${cls}"`, 5);
  reached('_status_snapshot ["ok",["d"', 300);
  const closing = 'github_closing_issues ["raise","ValueError","';
  for (const text of [
    "GitHub returned incomplete closing",
    "GitHub returned an invalid closing",
    "check GitHub access",
    "pass a GitHub target",
  ])
    reached(`${closing}${text}`, 20);
  for (const cls of ["LandingRetry", "_GraphQLRejection", "UnicodeDecodeError"])
    reached(`github_closing_issues ["raise","${cls}"`, 5);
  reached('github_closing_issues ["ok",["l",[["s"', 100);
  reached('github_closing_issues ["ok",["l",[]]', 20);
  const contexts = '_check_contexts ["raise","ValueError","GitHub returned ';
  for (const text of [
    "incomplete commits",
    "an invalid commit",
    "incomplete statusCheckRollup",
    "an invalid statusCheckRollup",
    "incomplete required",
  ])
    reached(`${contexts}${text}`, 10);
  for (const cls of ["UnknownRequiredChecks", "KeyError", "AttributeError"])
    reached(`_check_contexts ["raise","${cls}"`, 10);
  reached('_check_contexts ["ok",["n"]', 50);
  reached('_check_contexts ["ok",["d"', 50);
  for (const shape of ['[["b",false],["n"]]', '[["b",true],["n"]]', '[["b",true],["s"'])
    reached(`policy_blob_oid_from_graphql ["ok",["l",${shape}`, 50);
  reached('base_tip_oid_from_graphql ["ok",["s"', 100);
  reached('base_tip_oid_from_graphql ["ok",["n"]', 100);
});
