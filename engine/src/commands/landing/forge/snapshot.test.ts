// The status snapshot reads (cases.md F4.1-F4.9, F5, Q15): the policy and base blob facts, the
// rollup a snapshot carries, the closing issue references, and the Python value operations they
// use. Each row names the exception Python raises, or the defer where only Python could answer.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { test } from "node:test";

import type { Exec, ExecOutcome, ExecRequest } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import {
  baseTipOidFromGraphql,
  checkContexts,
  dictGet,
  githubClosingIssues,
  GraphQLRejection,
  iterate,
  LandingRetry,
  policyBlobDigest,
  policyBlobOidFromGraphql,
  PyAttributeError,
  PyFloat,
  pyEq,
  pyJsonLoads,
  PyKeyError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  intOf,
  QueueOutcomeUnknown,
  seenIn,
  sortedText,
  statusSnapshot,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { GhContext, PyJson } from "./entry.ts";

const HEAD = "0123456789abcdef0123456789abcdef01234567";
const OID = "a".repeat(40);
const json = (text: string): PyJson => pyJsonLoads(text);
const exit = (stdout: string | Uint8Array, status = 0) =>
  ({
    kind: "exit",
    status,
    stdout: typeof stdout === "string" ? new TextEncoder().encode(stdout) : stdout,
    stderr: new Uint8Array(),
  }) as const;

/** A context whose `Exec` pops scripted outcomes and records each request's argv. */
function context(outcomes: ExecOutcome[]) {
  const seen: ExecRequest[] = [];
  const exec: Exec = (request) => {
    seen.push(request);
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
  return { ctx, seen, left: () => outcomes.length };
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

/** The variables of a gh graphql argv after the query, as `[flag, pair]` pairs. */
const variables = (request: ExecRequest | undefined): string[][] => {
  const args = request?.args ?? [];
  const pairs: string[][] = [];
  for (let at = 6; at + 1 < args.length; at += 2) pairs.push([args[at] ?? "", args[at + 1] ?? ""]);
  return pairs;
};
const query = (request: ExecRequest | undefined): string =>
  (request?.args[5] ?? "").slice("query=".length);

void test("Python value operations for the snapshot: .get, iteration, ==, in and sorted", () => {
  const dict = json('{"a":1}');
  assert.equal(dictGet(dict, "a"), 1);
  assert.equal(dictGet(dict, "b"), undefined);
  for (const value of [null, [], "x", 5, undefined])
    raises(() => dictGet(value, "a"), PyAttributeError);
  assert.deepEqual(iterate(json("[1,2]")), [1, 2]);
  assert.deepEqual(iterate("a\u{1f600}"), ["a", "\u{1f600}"], "a str yields code points");
  assert.deepEqual(iterate(json('{"k":1,"j":2}')), ["k", "j"], "a dict yields its keys");
  for (const value of [null, 5, true, new PyFloat(1), undefined])
    raises(() => iterate(value), PyTypeError);
  assert.ok(pyEq(true, 1) && pyEq(1, new PyFloat(1)) && pyEq(false, 0), "True == 1 == 1.0");
  assert.ok(pyEq(null, undefined) && pyEq("a", "a"));
  assert.ok(!pyEq("1", 1) && !pyEq(null, 0) && !pyEq(json("[]"), json("{}")));
  assert.ok(!pyEq(new PyFloat(Number.NaN), new PyFloat(Number.NaN)), "nan != nan");
  assert.ok(pyEq(json("[1]"), json("[true]")));
  assert.ok(!pyEq(json('{"a":null}'), json('{"b":null}')));
  assert.ok(seenIn(true, [1]) && !seenIn("c", ["d"]));
  raises(() => seenIn(json("[]"), []), PyTypeError, "unhashable type");
  raises(() => seenIn(json("{}"), []), PyTypeError);
  assert.deepEqual(sortedText(["b", "B", "a", "\u00e9"]), ["B", "a", "b", "\u00e9"]);
  assert.deepEqual(sortedText(["😀a", "\uffff", "😀"]), ["\uffff", "😀", "😀a"]);
  assert.deepEqual(sortedText(["\ud800\udc00", "\udc00"]), ["\udc00", "\ud800\udc00"]); // U+DC00 sorts below U+10000
  assert.deepEqual(sortedText(["\ue000", "\udc00"]), ["\udc00", "\ue000"], "lone ones keep order");
});

void test("policy and base blob facts fail closed on a missing or malformed field (F4.1, F4.2)", () => {
  const digest = (orch: string, agents: string) =>
    createHash("sha256").update(`${orch}\0${agents}`).digest("hex");
  assert.equal(policyBlobDigest(OID, ""), digest(OID, ""));
  const blob = (oid: string) => ({ __typename: "Blob", oid });
  const rows: [unknown, [boolean, string | null]][] = [
    [[], [false, null]],
    [{ agentsBlob: null }, [false, null]],
    [{ orchestrationBlob: null }, [false, null]],
    [{ orchestrationBlob: null, agentsBlob: null }, [true, digest("", "")]],
    [{ orchestrationBlob: blob(OID.toUpperCase()), agentsBlob: null }, [true, digest(OID, "")]],
    [
      { orchestrationBlob: blob("b".repeat(64)), agentsBlob: blob(OID) },
      [true, digest("b".repeat(64), OID)],
    ],
    [{ orchestrationBlob: "x", agentsBlob: null }, [true, null]],
    [{ orchestrationBlob: { __typename: "Tree", oid: OID }, agentsBlob: null }, [true, null]],
    [{ orchestrationBlob: { oid: OID }, agentsBlob: null }, [true, null]],
    [{ orchestrationBlob: blob("a".repeat(39)), agentsBlob: null }, [true, null]],
    [{ orchestrationBlob: { __typename: "Blob", oid: 5 }, agentsBlob: null }, [true, null]],
    [{ orchestrationBlob: null, agentsBlob: blob("\u212a".repeat(40)) }, [true, null]],
  ];
  for (const [repo, expected] of rows)
    assert.deepEqual(
      policyBlobOidFromGraphql(json(JSON.stringify(repo))),
      expected,
      JSON.stringify(repo),
    );
  assert.deepEqual(policyBlobOidFromGraphql(undefined), [false, null]);
  const tips: [unknown, string | null][] = [
    [{ baseRef: { target: { oid: OID.toUpperCase() } } }, OID],
    [{ baseRef: { target: { oid: "f".repeat(64) } } }, "f".repeat(64)],
    [{}, null],
    [{ baseRef: null }, null],
    [{ baseRef: { target: null } }, null],
    [{ baseRef: { target: { oid: "g".repeat(40) } } }, null],
    [{ baseRef: { target: { oid: 5 } } }, null],
    ["x", null],
  ];
  for (const [repo, expected] of tips)
    assert.equal(baseTipOidFromGraphql(json(JSON.stringify(repo))), expected, JSON.stringify(repo));
});

void test("_check_contexts reads the rollup on the PR head or names what is missing (F4.3-F4.9)", () => {
  const pull = (commits: unknown, head: unknown = HEAD) =>
    json(JSON.stringify({ headRefOid: head, commits }));
  const node = (commit: unknown) => ({ nodes: [{ commit: { oid: HEAD } }, { commit }] });
  const incomplete = "GitHub returned incomplete commits connection";
  for (const commits of [undefined, null, "x", {}, { nodes: "x" }, { nodes: [] }])
    raises(() => checkContexts(pull(commits)), PyValueError, incomplete);
  for (const commits of [{ nodes: ["x"] }, node(null), node("x")])
    raises(
      () => checkContexts(pull(commits)),
      PyValueError,
      "GitHub returned an invalid commit object",
    );
  const differs =
    "GitHub required checks are unknown: check-rollup commit differs from the PR head";
  raises(
    () => checkContexts(pull(node({ oid: OID, statusCheckRollup: null }))),
    UnknownRequiredChecks,
    differs,
  );
  raises(
    () => checkContexts(pull(node({ statusCheckRollup: null }))),
    UnknownRequiredChecks,
    differs,
  );
  raises(
    () => checkContexts(json('{"commits":{"nodes":[{"commit":{}}]}}')),
    PyKeyError,
    "'headRefOid'",
  );
  raises(() => checkContexts(json("[]")), PyAttributeError);
  raises(
    () => checkContexts(pull(node({ oid: HEAD }))),
    PyValueError,
    "GitHub returned incomplete statusCheckRollup field",
  );
  assert.equal(checkContexts(pull(node({ oid: HEAD, statusCheckRollup: null }))), null);
  raises(
    () => checkContexts(pull(node({ oid: HEAD, statusCheckRollup: [] }))),
    PyValueError,
    "GitHub returned an invalid statusCheckRollup response",
  );
  for (const rollup of [{ contexts: [] }, { contexts: "x" }])
    raises(
      () => checkContexts(pull(node({ oid: HEAD, statusCheckRollup: rollup }))),
      PyValueError,
      "GitHub returned incomplete required check contexts",
    );
  raises(
    () => checkContexts(pull(node({ oid: HEAD, statusCheckRollup: "x" }))),
    PyValueError,
    "GitHub returned an invalid statusCheckRollup response",
  );
  for (const rollup of [{}, { contexts: null }, { contexts: { nodes: {} } }])
    raises(
      () => checkContexts(pull(node({ oid: HEAD, statusCheckRollup: rollup }))),
      PyValueError,
      "GitHub returned incomplete required check contexts",
    );
  const contexts = checkContexts(
    pull(node({ oid: HEAD, statusCheckRollup: { contexts: { nodes: [] } } })),
  );
  assert.deepEqual(contexts, json('{"nodes":[]}'));
  assert.equal(
    checkContexts(pull(node({ oid: 1, statusCheckRollup: null }), true)),
    null,
    "True == 1",
  );
});

const pullJson = (extra: Record<string, unknown> = {}) => ({
  headRefOid: HEAD,
  baseRefName: "main",
  merged: false,
  ...extra,
});
const page = (nodes: unknown, hasNextPage: unknown, endCursor: unknown = null) => ({
  nodes,
  pageInfo: { endCursor, hasNextPage },
});
const issue = (nameWithOwner: unknown, number: unknown) => ({
  number,
  repository: { nameWithOwner },
});
// The text "7.0" goes out as the JSON number 7.0, which Python reads as a float.
const closingPage = (links: unknown, head: unknown = HEAD, base: unknown = "main") =>
  exit(
    JSON.stringify({
      data: {
        repository: {
          pullRequest: { headRefOid: head, baseRefName: base, closingIssuesReferences: links },
        },
      },
    }).replaceAll('"7.0"', "7.0"),
  );

void test("_status_snapshot sends Python's variables and adds the policy facts (F4, Q15)", () => {
  const bare = context([exit(JSON.stringify({ data: { repository: { pullRequest: [1] } } }))]);
  assert.deepEqual(statusSnapshot(bare.ctx, "github.com", "o/r", "7", { cursor: 0 }), json("[1]"));
  const [request] = bare.seen;
  assert.deepEqual(variables(request), [
    ["-f", "owner=o"],
    ["-f", "name=r"],
    ["-F", "number=7"],
  ]);
  assert.ok(query(request).includes(", $cursor:String) {"), "checks declare the cursor");
  assert.ok(!query(request).includes("orchestrationBlob"));
  assert.deepEqual(request?.args.slice(0, 4), ["api", "--hostname", "github.com", "graphql"]);

  const repo = {
    baseRef: { target: { oid: OID.toUpperCase() } },
    orchestrationBlob: null,
    agentsBlob: { __typename: "Blob", oid: OID },
    pullRequest: pullJson({
      closingIssuesReferences: page([issue("o/r", 3), issue("a/b", 9), issue("o/r", 3)], false),
    }),
  };
  const policy = context([exit(JSON.stringify({ data: { repository: repo } }))]);
  const snapshot = statusSnapshot(policy.ctx, "github.com", "o/r", "7", {
    cursor: "MTc",
    includeChecks: false,
    policyRef: "main",
  });
  assert.deepEqual(variables(policy.seen[0]), [
    ["-f", "owner=o"],
    ["-f", "name=r"],
    ["-F", "number=7"],
    ["-f", "cursor=MTc"],
    ["-f", "baseRefQual=refs/heads/main"],
    ["-f", "orchExpr=main:.agents/orchestration.md"],
    ["-f", "agentsExpr=main:AGENTS.md"],
  ]);
  const text = query(policy.seen[0]);
  assert.ok(
    text.includes("$number:Int!, $baseRefQual:String!") && !text.includes("commits(last:1)"),
  );
  assert.ok(text.includes("closingIssuesReferences(first:100) {"));
  assert.ok(snapshot instanceof Map);
  assert.deepEqual(
    [...snapshot.keys()],
    [
      "headRefOid",
      "baseRefName",
      "merged",
      "closingIssuesReferences",
      "_policy_blob_present",
      "_policy_blob_oid",
      "_base_tip_oid",
      "_linked_issues",
    ],
  );
  assert.equal(snapshot.get("_policy_blob_oid"), policyBlobDigest("", OID));
  assert.equal(snapshot.get("_base_tip_oid"), OID);
  assert.deepEqual(snapshot.get("_linked_issues"), ["github.com/a/b#9", "github.com/o/r#3"]);

  for (const links of [
    null,
    "x",
    { nodes: "x", pageInfo: { hasNextPage: false } },
    { nodes: [] },
    page([], "no"),
  ]) {
    const shown = {
      data: { repository: { pullRequest: pullJson({ closingIssuesReferences: links }) } },
    };
    const read = context([exit(JSON.stringify(shown))]);
    const out = statusSnapshot(read.ctx, "github.com", "o/r", "7", { policyRef: "main" });
    assert.ok(
      out instanceof Map && !out.has("_linked_issues") && out.get("_policy_blob_present") === false,
    );
  }
  const listed = context([exit(JSON.stringify({ data: { repository: { pullRequest: [] } } }))]);
  raises(
    () => statusSnapshot(listed.ctx, "h", "o/r", "7", { policyRef: "main" }),
    PyAttributeError,
  );
  const missing = context([exit(JSON.stringify({ data: {} }))]);
  raises(() => statusSnapshot(missing.ctx, "h", "o/r", "7"), PyKeyError, "'repository'");
  for (const slug of ["o", "o/r/x"])
    raises(() => statusSnapshot(context([]).ctx, "h", slug, "7"), PyValueError);
  assert.equal(intOf(" 7"), 7);
  assert.equal(intOf("１_２"), 12);
  for (const number of ["x7", "7e3"]) raises(() => intOf(number), PyValueError);
  raises(() => statusSnapshot(context([]).ctx, "h", "o/r", "9007199254740993"), Defer);
});

void test("_status_snapshot reads the remaining closing references with Python's paging", () => {
  const first = {
    data: {
      repository: {
        pullRequest: pullJson({ closingIssuesReferences: page([issue("o/r", 1)], true, "c1") }),
      },
    },
  };
  const read = context([
    exit(JSON.stringify(first)),
    closingPage(page([issue("o/r", 2), issue("o/r", 1)], false)),
  ]);
  const out = statusSnapshot(read.ctx, "github.com", "o/r", "7", { policyRef: "main" });
  assert.ok(out instanceof Map);
  assert.deepEqual(out.get("_linked_issues"), ["github.com/o/r#1", "github.com/o/r#2"]);
  assert.deepEqual(variables(read.seen[1]), [
    ["-f", "owner=o"],
    ["-f", "name=r"],
    ["-F", "number=7"],
  ]);
  const errors = JSON.stringify({ errors: [{ message: "Not allowed" }], data: null });
  raises(
    () => statusSnapshot(context([exit(errors)]).ctx, "h", "o/r", "7"),
    GraphQLRejection,
    "Not allowed",
  );
  const partial = JSON.stringify({ errors: [{ message: "two\nlines" }], data: null });
  raises(() => statusSnapshot(context([exit(partial)]).ctx, "h", "o/r", "7"), QueueOutcomeUnknown);
  // Python sends int("07") but reads the rest from the target it spells with "07".
  const padded = context([exit(JSON.stringify(first))]);
  raises(
    () => statusSnapshot(padded.ctx, "github.com", "o/r", "07", { policyRef: "main" }),
    PyValueError,
    "pass a GitHub target as HOST/OWNER/REPO#NUMBER",
  );
  assert.deepEqual(variables(padded.seen[0])[2], ["-F", "number=7"]);
});

void test("github_closing_issues pages until the last page at the exact head and base (F5)", () => {
  raises(
    () => githubClosingIssues(context([]).ctx, "github.com/o/r#0", HEAD, "main"),
    PyValueError,
    "pass a GitHub target as HOST/OWNER/REPO#NUMBER",
  );
  for (const target of [
    "o/r#7",
    "github.com/o#7",
    "github.com/o/r/x#7",
    "-h/o/r#7",
    "github.com/o/r#07",
    "h_x/o/r#1",
    "github.com/\u00e9/r#1",
    "h:1/o/r#1",
    "github.com/o/r#7\n",
  ])
    raises(
      () => githubClosingIssues(context([]).ctx, target, HEAD, "main"),
      PyValueError,
      "pass a GitHub target as HOST/OWNER/REPO#NUMBER",
    );

  const two = context([
    closingPage(page([issue("o/r", 5), issue("a/b", 2)], true, "c1")),
    closingPage(page([issue("o/r", 5), issue("z/z", "7.0"), issue("o/r", true)], false)),
  ]);
  assert.deepEqual(githubClosingIssues(two.ctx, "ghe.example/o_x-1/r.y_z#12", HEAD, "main"), [
    "ghe.example/a/b#2",
    "ghe.example/o/r#5",
    "ghe.example/o/r#True",
    "ghe.example/z/z#7.0",
  ]);
  assert.deepEqual(variables(two.seen[0]), [
    ["-f", "owner=o_x-1"],
    ["-f", "name=r.y_z"],
    ["-F", "number=12"],
  ]);
  assert.deepEqual(variables(two.seen[1]).at(-1), ["-f", "cursor=c1"]);
  assert.equal(two.seen[0]?.args[2], "ghe.example");
  assert.equal(two.left(), 0);

  raises(
    () =>
      githubClosingIssues(
        context([closingPage(page([], false), OID)]).ctx,
        "h/o/r#1",
        HEAD,
        "main",
      ),
    LandingRetry,
    "forge range changed before execution",
  );
  raises(
    () =>
      githubClosingIssues(
        context([closingPage(page([], false), HEAD, "dev")]).ctx,
        "h/o/r#1",
        HEAD,
        "main",
      ),
    LandingRetry,
  );
  assert.deepEqual(
    githubClosingIssues(context([closingPage(page([], false), 1)]).ctx, "h/o/r#1", true, "main"),
    [],
  );

  const pagination = "GitHub returned incomplete closing reference pagination";
  for (const links of [
    null,
    { nodes: [] },
    { nodes: [], pageInfo: [] },
    page([], "true"),
    page([], null),
  ])
    raises(
      () => githubClosingIssues(context([closingPage(links)]).ctx, "h/o/r#1", HEAD, "main"),
      PyValueError,
      pagination,
    );
  const cursor = "GitHub returned an invalid closing reference cursor";
  for (const end of [null, "", 0, false])
    raises(
      () =>
        githubClosingIssues(
          context([closingPage(page([], true, end))]).ctx,
          "h/o/r#1",
          HEAD,
          "main",
        ),
      PyValueError,
      cursor,
    );
  const repeat = context([closingPage(page([], true, "c1")), closingPage(page([], true, "c1"))]);
  raises(() => githubClosingIssues(repeat.ctx, "h/o/r#1", HEAD, "main"), PyValueError, cursor);

  const access = "check GitHub access to PR status and closing references";
  const failures: ExecOutcome[][] = [
    [exit("", 1)],
    [{ kind: "timeout" }],
    [{ kind: "error", message: "spawnSync gh ENOENT" }],
    [exit("{")],
    [exit('{"data":1,"data":2}')],
    [exit("[]")],
    [exit('{"data":{}}')],
    [exit("{}")],
    [closingPage(page([issue("o/r", 1)], true, ["c"]))],
    [closingPage(page("x", false))],
    [closingPage(page([5], false))],
    [closingPage(page([{ number: 1 }], false))],
    [closingPage({ pageInfo: { hasNextPage: false } })],
  ];
  for (const outcomes of failures)
    raises(
      () => githubClosingIssues(context(outcomes).ctx, "h/o/r#1", HEAD, "main", { timeout: 5 }),
      PyValueError,
      access,
    );
  raises(
    () =>
      githubClosingIssues(
        context([exit(JSON.stringify({ errors: [{ message: "m" }] }))]).ctx,
        "h/o/r#1",
        HEAD,
        "main",
      ),
    GraphQLRejection,
    "check GitHub GraphQL access and rerun land-check",
  );
  raises(
    () =>
      githubClosingIssues(context([exit(Uint8Array.from([0xff]))]).ctx, "h/o/r#1", HEAD, "main"),
    PyUnicodeError,
  );
  assert.deepEqual(
    githubClosingIssues(
      context([
        closingPage(page([issue({ a: 1 }, 1), issue("😀/x", 1), issue("\uffff/x", 1)], false)),
      ]).ctx,
      "h/o/r#1",
      HEAD,
      "main",
    ),
    ["h/{'a': 1}#1", "h/\uffff/x#1", "h/😀/x#1"],
  );
  raises(
    () => githubClosingIssues(context([]).ctx, `h/o/r#${"9".repeat(17)}`, HEAD, "main"),
    Defer,
  );
});
