// The GitHub landing operations (cases.md F6, Q22): the operation and target checks, the
// canonical repository and number, the read, status and merge operations, the base branch ref
// read with Python's `quote`, the range check, and the read each failure names. Each row names
// the class and text Python raises.
import assert from "node:assert/strict";
import { test } from "node:test";

import { LandingRetry, PyKeyError, PyTypeError, PyValueError } from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";
import {
  BASE,
  CHANGED,
  dict,
  ENTRY,
  failed,
  HAPPY,
  HEAD,
  land,
  ok,
  OTHER,
  pull,
  raises,
  ref,
  request,
  snapshot,
  TARGET,
} from "./landing-rows.test.ts";

void test("the operation and the target come first (F6.1, F6.2, Q22)", () => {
  raises(
    land([], request({ operation: "land" })).result,
    PyValueError,
    "use read, merge, queue or status",
  );
  raises(
    land([], request({ operation: 5 })).result,
    PyValueError,
    "use read, merge, queue or status",
  );
  raises(land([], dict({ target: TARGET })).result, PyKeyError, "'operation'");
  raises(land([], dict({ operation: "read" })).result, PyKeyError, "'target'");
  raises(land([], request({ target: 7 })).result, PyTypeError);
  const pass = "pass a GitHub target as HOST/OWNER/REPO#NUMBER";
  for (const target of ["o/r#7", "github.com/o/r#07", "github.com/o/r#7 ", "-x.com/o/r#7"])
    raises(land([], request({ target })).result, PyValueError, pass);
  // An upper-case host passes the pattern; the canonical check compares the lower-cased host.
  const upper = land([ok(pull())], request({ target: "GitHub.com/o/r#7" }));
  raises(upper.result, PyValueError, { start: "use the canonical GitHub repository" });
  assert.deepEqual(upper.args[0]?.slice(0, 4), [
    "api",
    "--hostname",
    "GitHub.com",
    "repos/o/r/pulls/7",
  ]);
});

void test("the canonical repository and number, and the read of a merged PR (F6.4, F6.5)", () => {
  const canonical = "use the canonical GitHub repository and pull number returned by the forge";
  raises(land([ok(pull({ number: 8 }))], request()).result, PyValueError, canonical);
  // Python formats the number with `str`: `7.0` and `True` miss, as `"07"` does.
  const numbered = (number: string) =>
    land([ok(JSON.stringify(pull()).replace('"number":7', `"number":${number}`))], request());
  for (const number of ["7.0", "true", '"07"'])
    raises(numbered(number).result, PyValueError, canonical);
  // A list or dict prints with brackets, which the target never holds (#861 R2).
  for (const number of ['["7"]', '{"7":1}'])
    raises(numbered(number).result, PyValueError, canonical);
  for (const name of [["o/r"], { "o/r": 1 }])
    raises(
      land([ok(pull({}, { repo: { full_name: name } }))], request()).result,
      PyValueError,
      canonical,
    );
  raises(
    land([ok(pull({}, { repo: { full_name: "O/R" } }))], request()).result,
    PyValueError,
    canonical,
  );
  const read = dict({ operation: "read", target: TARGET, merged: true });
  const merged = land([ok(pull({ merged: true, state: "closed" }))], read);
  const range = {
    repo: "github.com/o/r",
    target: TARGET,
    base: BASE,
    base_ref: "main",
    head: HEAD,
  };
  assert.deepEqual(merged.result, dict(range));
  assert.equal(merged.left, 0);
  const gone = "GitHub no longer reports the pull request as merged";
  for (const value of [false, 1, "true"])
    raises(land([ok(pull({ merged: value }))], read).result, PyValueError, gone);
  // A str number formats the same as the int, so it passes the canonical check.
  const text7 = land(
    [ok(pull({ number: "7" })), ok(ref())],
    dict({ operation: "read", target: TARGET }),
  );
  assert.equal((text7.result as PyObject).get("target"), TARGET);
  // `merged` that is falsy reads the open PR as usual.
  const unmerged = land(
    [ok(pull()), ok(ref())],
    dict({ operation: "read", target: TARGET, merged: 0 }),
  );
  assert.deepEqual(unmerged.result, dict({ ...range, draft: false }));
});

void test("a closed or draft PR, and the base ref read (F6.6-F6.8)", () => {
  const closed = "GitHub pre-check failed (PR is closed); make the PR open and ready";
  const draft = "GitHub pre-check failed (PR is a draft); make the PR open and ready";
  raises(
    land([ok(pull({ state: "closed", draft: true }))], request()).result,
    LandingRetry,
    closed,
  );
  raises(land([ok(pull({ state: "OPEN" }))], request()).result, LandingRetry, closed);
  for (const value of [true, 1, "x", [0]])
    raises(land([ok(pull({ draft: value }))], request()).result, LandingRetry, draft);
  const read = dict({ operation: "read", target: TARGET });
  const body = land([ok(pull({ body: "Closes #1", draft: 0 })), ok(ref())], read);
  const range = {
    repo: "github.com/o/r",
    target: TARGET,
    base: BASE,
    base_ref: "main",
    head: HEAD,
  };
  assert.deepEqual(body.result, dict({ ...range, draft: 0, body: "Closes #1" }));
  assert.deepEqual(body.args[1]?.slice(2), ["github.com", "repos/o/r/git/ref/heads/main"]);
  const noBody = land(
    [ok(pull({ body: null })), ok(ref({ object: { type: "commit", sha: OTHER } }))],
    read,
  );
  assert.deepEqual(noBody.result, dict({ ...range, base: OTHER, draft: false }));
  // `quote(..., safe="/")`: UTF-8 bytes, upper-case escapes, and `_.-~/` kept.
  for (const [branch, path] of [
    ["release/week#12+%", "heads/release/week%2312%2B%25"],
    ["\u00e9t\u00e9 x", "heads/%C3%A9t%C3%A9%20x"],
    ["a_b.c-d~e", "heads/a_b.c-d~e"],
    ["a\tb", "heads/a%09b"],
    ["", "heads/"],
  ] as const) {
    const run = land([ok(pull({}, { ref: branch })), ok(ref({}, branch))], read);
    assert.equal(run.args[1]?.[3], `repos/o/r/git/ref/${path}`);
    assert.equal((run.result as PyObject).get("base_ref"), branch);
  }
  // A branch that is not a str, or a lone surrogate, fails before the ref read.
  const garbled = "GitHub pre-check failed (read the pull request): invalid gh response";
  for (const branch of [5, null, "a\ud800"]) {
    const run = land([ok(pull({}, { ref: branch }))], read);
    raises(run.result, LandingRetry, garbled);
    assert.equal(run.args.length, 1);
  }
  const exact = "read the exact GitHub base branch ref before landing";
  for (const fields of [{ ref: "refs/heads/dev" }, { object: { type: "tag", sha: BASE } }])
    raises(land([ok(pull()), ok(ref(fields))], read).result, PyValueError, exact);
  const tip = "GitHub pre-check failed (read the target branch tip): invalid gh response";
  raises(land([ok(pull()), ok(ref({ object: { sha: BASE } }))], read).result, LandingRetry, tip);
});

void test("the range check and the refused direct merge (F6.9-F6.11)", () => {
  for (const fields of [
    { repo: "github.com/O/R" },
    { expected_base_ref: "dev" },
    { expected_head: OTHER },
    { expected_base: OTHER },
  ])
    raises(land([ok(pull()), ok(ref())], request(fields)).result, LandingRetry, CHANGED);
  // A queue with `verify_base` leaves the base to the caller's check.
  const seen: PyJson[][] = [];
  const verifyBase = (base: PyJson, blob: PyJson) => void seen.push([base, blob]);
  const queue = land(HAPPY, request({ expected_base: OTHER }), { verifyBase });
  assert.equal(queue.result, "2026-01-02T00:00:00Z");
  // The blob is the digest of both policy blobs: 64 hex digits.
  const hex = (blob: PyJson) =>
    typeof blob === "string" && blob.length === 64 && BigInt(`0x${blob}`) > 0n;
  assert.deepEqual(
    seen.map(([base, blob]) => [base, hex(blob ?? null)]),
    [[BASE, true]],
  );
  const merge = request({ operation: "merge", expected_base: OTHER });
  raises(land([ok(pull()), ok(ref())], merge, { verifyBase }).result, LandingRetry, CHANGED);
  // Only a read takes `merged`; a queue reads the open PR and enqueues it.
  assert.equal(land(HAPPY, request({ merged: true })).result, ENTRY.enqueuedAt);
  const direct = land([ok(pull()), ok(ref())], request({ operation: "merge" }));
  raises(
    direct.result,
    PyValueError,
    "GitHub direct merge cannot condition on the target tip; use the repository merge queue " +
      "or rerun land-check with --adapter pointing to a target-conditional executable",
  );
  const missing = land([ok(pull()), ok(ref())], dict({ operation: "queue", target: TARGET }));
  const step = "GitHub enqueue pre-check failed (read the target branch tip): invalid gh response";
  raises(missing.result, LandingRetry, step);
});

void test("each operation names the read in flight (F6.3, F6.12)", () => {
  const notFound = failed("gh: Not Found (HTTP 404)\n");
  const prefixes = [
    ["queue", "GitHub enqueue pre-check failed"],
    ["read", "GitHub pre-check failed"],
    ["merge", "GitHub merge pre-check failed"],
  ] as const;
  for (const [operation, prefix] of prefixes) {
    const req = request({ operation });
    const first = land([notFound], req).result;
    raises(first, LandingRetry, `${prefix} (read the pull request): gh: Not Found (HTTP 404)`);
    const second = land([ok(pull()), { kind: "timeout" }], req, { timeout: 15 }).result;
    raises(
      second,
      LandingRetry,
      `${prefix} (read the target branch tip): gh timed out after 15 seconds`,
    );
    const decode = land([ok("{")], req).result;
    raises(decode, LandingRetry, `${prefix} (read the pull request): invalid gh response`);
    raises(
      land([ok([])], req).result,
      LandingRetry,
      `${prefix} (read the pull request): invalid gh response`,
    );
    const spawn = land([{ kind: "error", message: "spawnSync gh ENOENT" }], req).result;
    raises(spawn, LandingRetry, { start: `${prefix} (read the pull request): cannot run gh: ` });
  }
  const node = land([ok(pull({ node_id: undefined })), ok(ref())], request());
  raises(
    node.result,
    LandingRetry,
    "GitHub enqueue pre-check failed (read the PR node ID): invalid gh response",
  );
  const status = request({ operation: "status", admitted: false });
  // The status read retries without checks before it fails.
  const unread = land([notFound, notFound], status);
  raises(unread.result, PyValueError, { start: "GitHub queue status failed: " });
  assert.equal(unread.left, 0);
  const read = land([ok(snapshot()), ok(snapshot())], status);
  assert.equal((read.result as PyObject).get("status"), "not admitted");
  assert.deepEqual(read.args[0]?.slice(0, 4), ["api", "--hostname", "github.com", "graphql"]);
});
