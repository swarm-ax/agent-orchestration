// Unit rows for `_landing_forge_call` (cases.md F8.1-F8.7, Q17): the request, `--forge-state`, the
// GitHub request fields, the attestation, GitHub's spelling, the range shape and the linked issues.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import {
  FailedRequiredChecks,
  isDict,
  landingForgeCall,
  LandingRetry,
  PyKeyError,
  PyInt,
  PyOSError,
  PyValueError,
  RecoverableError,
} from "./entry.ts";
import type { ForgeCallOptions, GhContext, PyJson, PyObject } from "./entry.ts";
import {
  BASE,
  check,
  dict,
  ENTRY,
  failed,
  HEAD,
  ok,
  OTHER,
  pull,
  py,
  queued,
  raises,
  ref,
  snapshot,
  TARGET,
  text,
} from "./landing-rows.test.ts";

const ADAPTER = "/opt/forge/adapter";
const ITEM = "forge.example/a/b#7";
const RANGE = { repo: "forge.example/a/b", target: ITEM, base: BASE, base_ref: "main", head: HEAD };
const LIVE = { repo: "github.com/o/r", base: BASE, base_ref: "main", head: HEAD };
const SHAPE =
  "make the forge adapter return a canonical repo, matching target, base ref, and full base and head SHAs";
const LINKED =
  "make the forge adapter return linked_issues as canonical HOST/REPO-PATH#ITEM strings";

/** A forge call on scripted runs and files: the result or error, and each spawn's file and stdin. */
function call(
  a: Record<string, unknown>,
  operation: string,
  outcomes: ExecOutcome[],
  current: object | null = null,
  options: ForgeCallOptions = {},
  files: Record<string, string> = {},
) {
  const runs = [...outcomes];
  const spawns: string[][] = [];
  const exec: Exec = (spawn) => {
    spawns.push([spawn.file, new TextDecoder().decode(spawn.input)]);
    const outcome = runs.shift();
    assert.ok(outcome, "unexpected run");
    return outcome;
  };
  const clock = { monotonic: () => 0 };
  const ctx: GhContext = {
    exec,
    clock,
    probe: () => "runs",
    plain: () => true,
    cwd: "/repo",
    env: { PATH: "/bin" },
  };
  const readFile = (path: string): Uint8Array => {
    const content = files[path];
    if (content === undefined) throw new PyOSError("No such file or directory");
    return text(content);
  };
  const ports = { gh: ctx, readFile, home: "/home/me" };
  let result: PyJson | Error;
  try {
    result = landingForgeCall(
      ports,
      a,
      operation,
      current === null ? null : dict(current),
      options,
    );
  } catch (error) {
    if (error instanceof assert.AssertionError || !(error instanceof Error)) throw error;
    result = error;
  }
  return { result, spawns, left: runs.length };
}
const executable = { target: ITEM, adapter: ADAPTER, operation: null, receipt: null };
const github = { target: TARGET, adapter: "github", operation: null, receipt: "receipt.json" };

void test("the request: the operation and target, the attestation, the range so far (F8.1)", () => {
  const read = call(executable, "read", [ok(RANGE)], null, { attestation: null });
  assert.deepEqual(read.spawns, [[ADAPTER, `{"operation": "read", "target": "${ITEM}"}`]]);
  assert.deepEqual(read.result, py(RANGE));
  const attested = call(executable, "read", [ok({ ...RANGE, attestation: { r: 1 } })], null, {
    attestation: py({ r: 1 }),
  });
  assert.equal(
    attested.spawns[0]?.[1],
    `{"operation": "read", "target": "${ITEM}", "attestation": {"r": 1}}`,
  );
  const queue = call(executable, "queue", [ok("")], { ...RANGE, decision: "land" });
  const expected = `"repo": "forge.example/a/b", "expected_base": "${BASE}", "expected_base_ref": "main", "expected_head": "${HEAD}"`;
  assert.equal(queue.spawns[0]?.[1], `{"operation": "queue", "target": "${ITEM}", ${expected}}`);
  raises(call(executable, "queue", [], { repo: "r", head: HEAD }).result, PyKeyError, "'base'");
  raises(call({ ...executable, target: 7 }, "read", []).result, Defer);
});

void test("--forge-state answers every operation from its file (F8.2)", () => {
  const files = {
    "/srv/state.json": JSON.stringify(RANGE),
    "/home/me/s.json": '{"status": "pending"}',
    "/srv/bom.json": "\ufeff{}",
    "/srv/bad.json": "{",
  };
  const state = (path: string, operation = "read") =>
    call(
      { ...executable, forge_state: path, adapter: "github" },
      operation,
      [],
      { ...RANGE, decision: "land" },
      {},
      files,
    );
  assert.deepEqual(state("/srv/state.json").result, py(RANGE));
  assert.deepEqual(state("~/s.json", "status").result, py({ status: "pending" }));
  assert.deepEqual(state("~/s.json", "queue").result, py({ status: "pending" }));
  for (const path of ["/srv/missing.json", "/srv/bom.json", "/srv/bad.json", "/srv/a\0b"])
    raises(state(path).result, PyValueError, "supply a readable --forge-state JSON file");
  raises(state("/srv/\udc80").result, Defer);
  const unset = call({ ...executable, forge_state: "" }, "read", [ok(RANGE)]);
  assert.deepEqual(unset.result, py(RANGE));
});

void test("the GitHub adapter's request: one call, linked issues, regimes, admission (F8.3)", () => {
  const merged = [ok(pull({ merged: true, state: "closed" }))];
  const once = { ...github, operation: "merge", receipt: null };
  const read = call({ ...once, _observed_landing: ["merged", HEAD] }, "read", merged).result;
  assert.deepEqual(read, py({ ...LIVE, target: TARGET }));
  raises(call(once, "read", merged).result, LandingRetry, {
    start: "GitHub pre-check failed (PR is closed)",
  });
  const queue = (
    issues: unknown,
    options: ForgeCallOptions = {},
    checks: unknown[] = [],
    fields: Record<string, unknown> = {},
  ) =>
    call(
      github,
      "queue",
      [ok(pull()), ok(ref()), ok(snapshot(fields, {}, checks)), ok(queued())],
      { ...LIVE, linked_issues: issues },
      options,
    ).result;
  assert.equal(queue(["github.com/o/r#1", "github.com/o/r#1", 5, ""]), ENTRY.enqueuedAt);
  raises(queue(["github.com/o/r#2"]), LandingRetry, "forge linked issues changed before execution");
  raises(queue(false), LandingRetry, "forge linked issues changed before execution");
  const nodes = [2, 1].map((number) => ({ number, repository: { nameWithOwner: "o/r" } }));
  const page = { hasNextPage: false, endCursor: null };
  const two = { closingIssuesReferences: { nodes, pageInfo: page } };
  assert.equal(queue(["github.com/o/r#2", "github.com/o/r#1"], {}, [], two), ENTRY.enqueuedAt);
  const failing = [check("FAILURE")];
  const live = ["github.com/o/r#1"];
  raises(queue(live, { mergeQueueChecks: "before-enqueue" }, failing), FailedRequiredChecks);
  assert.equal(queue(live, { mergeQueueChecks: "" }, failing), ENTRY.enqueuedAt);
  const moved = ok(snapshot({ headRefOid: OTHER }));
  const status = (decision: string) =>
    call(github, "status", [moved, moved], { ...LIVE, decision, enqueued_at: null })
      .result as PyObject;
  assert.equal(status("queued").get("status"), "removed");
  assert.equal(status("land").get("status"), "not admitted");
  const event = { createdAt: "2026-01-03T00:00:00Z", reason: "MERGE_CONFLICT" };
  const dropped = ok(snapshot({ timelineItems: { nodes: [event] } }));
  const admitted = { ...LIVE, decision: "queued", enqueued_at: ENTRY.enqueuedAt };
  const removed = call(github, "status", [dropped, dropped], admitted).result as PyObject;
  assert.equal(removed.get("reason"), "MERGE_CONFLICT");
});

void test("a read returns the attestation unchanged, then drops it (F8.5)", () => {
  const attestation = py({ review: "approved", n: 1 });
  const attested = (echo: unknown) =>
    call(
      executable,
      "read",
      [ok(echo === undefined ? RANGE : { ...RANGE, attestation: echo })],
      null,
      { attestation },
    ).result;
  assert.deepEqual(attested({ n: 1, review: "approved" }), py(RANGE));
  const verify =
    "verify the live review attestation for this forge item with the trusted executable adapter";
  for (const echo of [undefined, null, {}, { review: "approved", n: 2 }])
    raises(attested(echo), PyValueError, verify);
  raises(call(executable, "read", [ok([])], null, { attestation }).result, PyValueError, verify);
  const nulled = [ok({ ...RANGE, attestation: { b: null } })];
  const other = call(executable, "read", nulled, null, { attestation: py({ a: null }) });
  raises(other.result, PyValueError, verify);
});

void test("a GitHub read in another case takes the target's spelling (F8.5a)", () => {
  const spelled = { ...RANGE, repo: "GitHub.com/O/R", target: "GITHUB.COM/O/R#7" };
  const adapted = { ...executable, target: TARGET };
  assert.deepEqual(
    call(adapted, "read", [ok(spelled)]).result,
    py({ ...spelled, repo: "github.com/o/r", target: TARGET }),
  );
  raises(
    call(adapted, "read", [ok({ ...spelled, repo: "GitHub.com/O/S" })]).result,
    PyValueError,
    SHAPE,
  );
  raises(
    call(adapted, "read", [ok({ ...spelled, target: "GitHub.com/O/R#8" })]).result,
    PyValueError,
    SHAPE,
  );
  raises(
    call(executable, "read", [ok({ ...RANGE, target: "FORGE.example/a/b#7" })]).result,
    PyValueError,
    SHAPE,
  );
});

void test("the range has exactly its fields, as one-word text and full SHAs (F8.6, Q17)", () => {
  const read = (fields: Record<string, unknown>) =>
    call(executable, "read", [ok({ ...RANGE, ...fields })]).result;
  const extras = { draft: null, checks: [], merge_queue: true, linked_issues: [], body: 5 };
  assert.deepEqual(read(extras), py({ ...RANGE, ...extras }));
  assert.deepEqual(read({ base: "c".repeat(64) }), py({ ...RANGE, base: "c".repeat(64) }));
  for (const fields of [
    { attestation: 1 },
    { other: 1 },
    { repo: "" },
    { base_ref: 5 },
    { merge_queue: null },
    { merge_queue: 1 },
    { target: "forge.example/a/b#8" },
    { repo: "a b" },
    { base_ref: "main\u00a0x" },
    { base: BASE.toUpperCase() },
    { head: HEAD.slice(1) },
    { head: `${HEAD}\n` },
  ])
    raises(read(fields), PyValueError, SHAPE);
  for (const answer of [[], '"x"', null])
    raises(call(executable, "read", [ok(answer)]).result, PyValueError, SHAPE);
  const blank = call({ ...executable, target: "" }, "read", [ok({ ...RANGE, target: "" })]);
  raises(blank.result, PyValueError, SHAPE);
  const partial = { target: ITEM, base: BASE, base_ref: "main", head: HEAD };
  raises(call(executable, "read", [ok(partial)]).result, PyValueError, SHAPE);
});

void test("linked issues are canonical forge items; a one-call read says how to fix them (F8.7)", () => {
  const issued = (issues: unknown, a: Record<string, unknown> = executable) =>
    call(a, "read", [ok({ ...RANGE, linked_issues: issues })]).result;
  assert.deepEqual(
    issued(["forge.example/a/b#3"]),
    py({ ...RANGE, linked_issues: ["forge.example/a/b#3"] }),
  );
  for (const issues of [null, "forge.example/a/b#3", ["#3"], [3], { "forge.example/a/b#3": 1 }])
    raises(issued(issues), PyValueError, LINKED);
  const once = issued(["#3"], { ...executable, operation: "merge", adapter: "/opt/my adapter" });
  assert.ok(once instanceof RecoverableError);
  assert.deepEqual([once.message, once.recovery], [LINKED, `"\${EDITOR:-vi}" '/opt/my adapter'`]);
  assert.ok(
    !(
      issued(["#3"], { ...executable, operation: "merge", receipt: "r.json" }) instanceof
      RecoverableError
    ),
  );
  raises(
    call(executable, "read", [failed("boom\n")]).result,
    PyValueError,
    "check the forge adapter's read operation before retrying",
  );
});

void test("--forge-state keeps ints past 2**53 (B6m)", () => {
  const files = { "/srv/s.json": '{"status": "pending", "n": 12345678901234567890}' };
  const status = call(
    { ...executable, forge_state: "/srv/s.json" },
    "status",
    [],
    RANGE,
    {},
    files,
  );
  const { result } = status;
  assert.ok(!(result instanceof Error) && isDict(result));
  const n = result.get("n");
  assert.ok(n instanceof PyInt && n.value === 12345678901234567890n);
});
