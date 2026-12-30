// Unit rows for the executable adapter (cases.md F8.10-F8.14, Q18): the request on stdin, the
// deadline, the answer each operation reads, how each failure sorts, and the redaction.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import {
  isDict,
  LandingInvariant,
  LandingRetry,
  PendingRequiredChecks,
  PyFloat,
  PyInt,
  PyTypeError,
  PyValueError,
  pyDumps,
  QueueOutcomeUnknown,
  redactSecretValues,
  runExecutableAdapter,
} from "./entry.ts";
import type { AdapterOptions, GhContext, Launch, PyJson } from "./entry.ts";
import { BASE, dict, failed, HEAD, ok, py, raises, text } from "./landing-rows.test.ts";

const ADAPTER = "/opt/forge/adapter";
const RANGE = { repo: "forge.example/a/b", base: BASE, base_ref: "main", head: HEAD };
const REQUEST = { operation: "queue", target: "forge.example/a/b#7", repo: "forge.example/a/b" };

/** A run of the adapter: the result or error, the request each spawn got, and the clock reads. */
function adapt(
  outcomes: ExecOutcome[],
  operation: string,
  options: AdapterOptions = {},
  adapter: unknown = ADAPTER,
  ticks = [0],
  { current = RANGE, launch = "runs" }: { current?: object | null; launch?: Launch } = {},
) {
  const runs = [...outcomes];
  const spawns: { file: string; args: string[]; input: string; timeoutMs: number | undefined }[] =
    [];
  const exec: Exec = (call) => {
    const input = new TextDecoder().decode(call.input);
    spawns.push({ file: call.file, args: [...call.args], input, timeoutMs: call.timeoutMs });
    const outcome = runs.shift();
    assert.ok(outcome, "unexpected adapter run");
    return outcome;
  };
  let reads = 0;
  const clock = { monotonic: () => (reads++, (ticks.length > 1 ? ticks.shift() : ticks[0]) ?? 0) };
  const ctx: GhContext = {
    exec,
    clock,
    probe: () => launch,
    plain: () => true,
    cwd: "/repo",
    env: {},
  };
  let result: PyJson | Error;
  try {
    const request = dict({ ...REQUEST, operation });
    result = runExecutableAdapter(
      ctx,
      adapter,
      operation,
      request,
      current && dict(current),
      options,
    );
  } catch (error) {
    if (error instanceof assert.AssertionError || !(error instanceof Error)) throw error;
    result = error;
  }
  return { result, spawns, reads };
}

void test("json.dumps of the request: separators, ASCII escapes and floats (Q18)", () => {
  assert.equal(pyDumps(dict({ b: 1, a: [true, null] })), '{"b": 1, "a": [true, null]}');
  const escaped = '"~\\u00e9\\ud83d\\ude00\\u007f\\n\\"\\\\\\u0001\\udc00"';
  assert.equal(pyDumps('~é😀\x7f\n"\\\x01\udc00'), escaped);
  const floats = [1.5, 1e-7, 1e16, 0.1, -0, Number.NaN, Infinity, -Infinity].map(
    (v) => new PyFloat(v),
  );
  assert.equal(pyDumps(floats), "[1.5, 1e-07, 1e+16, 0.1, -0.0, NaN, Infinity, -Infinity]");
});

void test("a passed deadline holds a queue or merge and times out a read (F8.10)", () => {
  for (const operation of ["queue", "merge"]) {
    const held = adapt([], operation, { deadline: 10, pendingChecks: ["CI"] }, ADAPTER, [10]);
    raises(
      held.result,
      PendingRequiredChecks,
      `wait for required checks on ${HEAD}, then rerun this command (pending: CI)`,
    );
    assert.deepEqual([held.spawns.length, held.reads], [0, 1]);
    const named = adapt([], operation, { deadline: 10 }, ADAPTER, [11]).result;
    assert.ok(named instanceof PendingRequiredChecks);
    assert.deepEqual(named.names, ["required checks"]);
    // Python holds `current["head"]` as it is, or raises before the hold.
    raises(
      adapt([], operation, { deadline: 10 }, ADAPTER, [10], { current: null }).result,
      LandingInvariant,
    );
    raises(
      adapt([], operation, { deadline: 10 }, ADAPTER, [10], { current: {} }).result,
      LandingInvariant,
    );
    const empty = adapt([], operation, { deadline: 10 }, ADAPTER, [10], {
      current: { ...RANGE, head: null },
    }).result;
    assert.ok(
      empty instanceof PendingRequiredChecks &&
        empty.head === null &&
        empty.message.includes("on None,"),
    );
  }
  for (const operation of ["read", "status"])
    raises(
      adapt([], operation, { deadline: 10 }, ADAPTER, [10]).result,
      PyValueError,
      `forge adapter ${operation} timed out`,
    );
});

const PENDING = "GraphQL: Required status checks are pending (enqueuePullRequest)\n";
const timedOut: ExecOutcome = { kind: "timeout" };
const missing: ExecOutcome = { kind: "error", message: "spawnSync /opt/forge/adapter ENOENT" };

void test("the adapter runs alone with the request on stdin; reads parse its JSON (F8.11)", () => {
  const read = adapt(
    [ok('{"a": 1, "a": 2}')],
    "read",
    { timeout: 5, deadline: 10 },
    ADAPTER,
    [7.5],
  );
  assert.deepEqual(read.result, py({ a: 2 }));
  const [spawn] = read.spawns;
  assert.deepEqual([spawn?.file, spawn?.args, spawn?.timeoutMs], [ADAPTER, [], 2500]);
  assert.equal(
    spawn?.input,
    '{"operation": "read", "target": "forge.example/a/b#7", "repo": "forge.example/a/b"}',
  );
  assert.equal(adapt([ok("ignored")], "queue", { timeout: 5 }).spawns[0]?.timeoutMs, 5000);
  for (const operation of ["queue", "merge"])
    assert.equal(adapt([ok("not json")], operation).result, null);
  // Only the realpath `_validate_adapter` leaves runs as given; Python normalizes other spellings.
  for (const path of [
    "adapter",
    "~/adapter",
    "/opt//adapter",
    "/opt/./adapter",
    "/opt/../adapter",
    "/opt/",
  ])
    raises(adapt([], "read", {}, path).result, Defer);
  raises(adapt([], "read", {}, ADAPTER, [0], { launch: "unsure" }).result, Defer);
  raises(
    adapt([missing], "read", {}, ADAPTER, [0], { launch: "missing" }).result,
    PyValueError,
    "check the forge adapter's read operation before retrying",
  );
  raises(adapt([], "read", {}, null).result, PyTypeError);
  raises(
    adapt([], "read", {}, "/opt/a\0b").result,
    PyValueError,
    "check the forge adapter's read operation before retrying",
  );
  raises(
    adapt([], "queue", {}, "/opt/a\0b").result,
    LandingRetry,
    "forge adapter queue failed: embedded null byte",
  );
});

void test("a queue or merge failure is a pending hold, an unknown outcome or a retry (F8.12)", () => {
  const pending = adapt([failed(PENDING)], "queue", { pendingChecks: ["CI"] }).result;
  raises(pending, PendingRequiredChecks, { start: `wait for required checks on ${HEAD}` });
  raises(
    adapt([failed(PENDING)], "merge").result,
    LandingRetry,
    "forge adapter merge failed: GraphQL: Required status checks are pending (enqueuePullRequest)",
  );
  const failure = (outcome: ExecOutcome, operation: string, options: AdapterOptions = {}) =>
    adapt([outcome], operation, { timeout: 5, ...options }).result;
  raises(failure(failed("boom\n"), "queue"), LandingRetry, "forge adapter queue failed: boom");
  raises(
    failure(failed("boom\n"), "queue", { recoverQueue: true }),
    QueueOutcomeUnknown,
    "forge adapter queue failed: boom",
  );
  raises(
    failure(timedOut, "merge"),
    QueueOutcomeUnknown,
    "forge adapter merge failed: adapter timed out after 5 seconds",
  );
  // A refusal the adapter states (a lone 4xx, a start failure) is a retry even when recovering.
  raises(failure(failed("HTTP 404: Not Found\n"), "queue", { recoverQueue: true }), LandingRetry, {
    start: "forge adapter queue failed: HTTP 404",
  });
  raises(
    failure(missing, "queue", { recoverQueue: true }),
    LandingRetry,
    "forge adapter queue failed: cannot run adapter: No such file or directory",
  );
  const quiet: ExecOutcome = { kind: "exit", status: 3, stdout: text(""), stderr: text("") };
  raises(failure(quiet, "merge"), LandingRetry, "forge adapter merge failed: adapter exited 3");
  const garbled: ExecOutcome = {
    kind: "exit",
    status: 1,
    stdout: text(""),
    stderr: new Uint8Array([0xff]),
  };
  raises(
    failure(garbled, "queue"),
    LandingRetry,
    "forge adapter queue failed: invalid adapter response",
  );
  raises(
    adapt([failed(PENDING)], "queue", {}, ADAPTER, [0], { current: { ...RANGE, head: 7 } }).result,
    PendingRequiredChecks,
  );
  raises(
    failure(failed("token=abc https://u:p@h/x ghp_abcdefghijk\n"), "queue"),
    LandingRetry,
    "forge adapter queue failed: token=<redacted> https://u:<redacted>@h/x <redacted>",
  );
  // The redaction's cut stops the text before a character Python's tables decide (#1588 F1).
  raises(
    failure(failed(`${"x".repeat(400)} caf\u00e9\n`), "merge"),
    LandingRetry,
    `forge adapter merge failed: ${"x".repeat(400)}`,
  );
});

void test("a read or status failure names the operation (F8.13, F8.14)", () => {
  for (const operation of ["read", "status"]) {
    raises(
      adapt([timedOut], operation, { timeout: 5 }).result,
      PyValueError,
      `forge adapter ${operation} timed out`,
    );
    const check = `check the forge adapter's ${operation} operation before retrying`;
    for (const outcome of [failed("boom\n"), missing, ok(""), ok("{"), ok("\ufeff{}")])
      raises(adapt([outcome], operation).result, PyValueError, check);
  }
});

void test("secret values in adapter errors are redacted", () => {
  const rows: [string, string][] = [
    ['password="a b" api-key: x', "password=<redacted> api-key=<redacted>"],
    ["Authorization: Bearer abc def", "Authorization=<redacted> def"],
    [
      "my_token_name=1 x.secret-y='z' session=",
      "my_token_name=<redacted> x.secret-y=<redacted> session=",
    ],
    ["https://user.name:p@host/path", "https://user.name:<redacted>@host/path"],
    [
      "sk-abcdefgh AKIA12345678 xoxb-1234567 gho_abcdefgh",
      "<redacted> <redacted> xoxb-1234567 <redacted>",
    ],
    ["xtoken=1 tokens", "xtoken=<redacted> tokens"],
    ["https://u:secret=1@h/x", "https://u:secret=<redacted>"],
    ["https://a:b:c@h/x", "https://a:<redacted>@h/x"],
  ];
  for (const [given, redacted] of rows) assert.equal(redactSecretValues(given), redacted);
});

void test("an adapter's read or status keeps ints past 2**53 (B6m)", () => {
  for (const operation of ["read", "status"]) {
    const { result } = adapt([ok('{"status": "pending", "n": 12345678901234567890}')], operation);
    assert.ok(!(result instanceof Error) && isDict(result), operation);
    const n = result.get("n");
    assert.ok(n instanceof PyInt && n.value === 12345678901234567890n);
  }
});
