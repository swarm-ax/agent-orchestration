// The gh transport (cases.md F2.1-F2.7, Q4, Q10, Q15) and the Python value operations it uses:
// what reaches the `Exec` port, how output decodes, the exception each failure raises, and where
// the port defers because node would start a different program or feed it different input.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Exec, ExecOutcome, ExecRequest } from "../../../core/git-exec.ts";
import { Defer } from "../../review/report-text.ts";
import {
  byCodePoint,
  CalledProcessError,
  capped,
  DupKeyError,
  gh,
  graphql,
  GraphQLRejection,
  keyRepr,
  LandingInvariant,
  PyFloat,
  PyInt,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  pyStr,
  pyTruthy,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  run,
  TimeoutExpired,
  at,
} from "./entry.ts";
import type { GhContext, Launch } from "./entry.ts";

const bytes = (text: string | Uint8Array) =>
  typeof text === "string" ? new TextEncoder().encode(text) : text;
const exit = (stdout: string | Uint8Array, status = 0, stderr: string | Uint8Array = "") =>
  ({ kind: "exit", status, stdout: bytes(stdout), stderr: bytes(stderr) }) as const;

const runs: GhContext["probe"] = () => "runs";
const alike = () => true;

/** A context whose `Exec` pops scripted outcomes and records each request; gh runs from PATH. */
function context(outcomes: ExecOutcome[], ticks: number[] = [0], probe = runs) {
  const seen: ExecRequest[] = [];
  let reads = 0;
  const exec: Exec = (request) => {
    seen.push(request);
    const outcome = outcomes.shift();
    assert.ok(outcome, "unexpected gh run");
    return outcome;
  };
  const clock = { monotonic: () => ticks[Math.min(reads++, ticks.length - 1)] ?? 0 };
  const ctx: GhContext = { exec, clock, probe, plain: alike, cwd: "/repo", env: { PATH: "/bin" } };
  return { ctx, seen, reads: () => reads };
}

const thrown = (action: () => unknown): unknown => {
  try {
    action();
  } catch (error) {
    return error;
  }
  return assert.fail("expected a throw");
};

void test("Python value operations: subscripts, truthiness, str, repr and order", () => {
  const dict = pyJsonLoads('{"data":0,"x":null}');
  assert.equal(at(dict, "data"), 0);
  assert.equal(at(dict, "x"), null);
  assert.equal((thrown(() => at(dict, "it's")) as Error).message, `"it's"`);
  assert.ok(thrown(() => at(dict, "head")) instanceof PyKeyError);
  for (const value of [pyJsonLoads("[1]"), "s", null, 5, undefined])
    assert.ok(thrown(() => at(value, "data")) instanceof PyTypeError);
  const falsy = [undefined, null, false, 0, "", [], new Map(), new PyFloat(0)];
  const truthy = [true, 1, -1, "x", [0], dict, new PyFloat(Number.NaN), new PyFloat(0.1)];
  assert.deepEqual(
    falsy.map(pyTruthy),
    falsy.map(() => false),
  );
  assert.deepEqual(
    truthy.map(pyTruthy),
    truthy.map(() => true),
  );
  const shown = [undefined, null, true, false, "s", 7, new PyFloat(1), new PyFloat(1e16)];
  assert.deepEqual(shown.map(pyStr), ["None", "None", "True", "False", "s", "7", "1.0", "1e+16"]);
  assert.equal(pyStr([]), "[]");
  assert.equal(pyStr(new Map()), "{}");
  assert.deepEqual(["x", "a'b", 'q"', 1, true].map(keyRepr), ["'x'", `"a'b"`, `'q"'`, "1", "True"]);
  const safe = [Number.MAX_SAFE_INTEGER, -Number.MAX_SAFE_INTEGER, -0].map(pyStr);
  assert.deepEqual(safe, ["9007199254740991", "-9007199254740991", "0"]);
  for (const unsafe of [2 ** 53, 2 ** 53 + 2, -(2 ** 53), 1.5, Number.NaN, Infinity])
    assert.throws(() => pyStr(unsafe), Defer, "a number Python's int would print another way");
  assert.equal(keyRepr("\u2014"), "'—'");
  assert.equal(keyRepr("é"), "'é'");
  const order = ["b", "_", "a", "B", "\u2014", "ab", ""];
  assert.deepEqual(order.sort(byCodePoint), ["", "B", "_", "a", "ab", "b", "\u2014"]);
});

void test("run decodes like a Python text pipe and raises what subprocess.run raises", () => {
  const { ctx, seen } = context([exit("{\r\n}\r", 0, "hint: wait\n  - again\n")]);
  assert.equal(run(ctx, ["api", "x"], 15), "{\n}\n", "rc 0 ignores stderr (Q10)");
  assert.deepEqual(seen[0], {
    file: "gh",
    args: ["api", "x"],
    cwd: "/repo",
    env: { PATH: "/bin" },
    timeoutMs: 15_000,
    input: new Uint8Array(),
  });
  const bom = context([exit(Uint8Array.from([0xef, 0xbb, 0xbf, 0x7b]))]);
  assert.equal(run(bom.ctx, ["x"], undefined), "\ufeff{");
  assert.equal(bom.seen[0]?.timeoutMs, undefined);
  const ms = [new PyFloat(0.0001), new PyFloat(2.5), new PyFloat(1.0005)].map((timeout) => {
    const { ctx: timed, seen: calls } = context([exit("")]);
    run(timed, ["x"], timeout);
    return calls[0]?.timeoutMs;
  });
  assert.deepEqual(ms, [1, 2500, 1001]);
  const failed = thrown(() => run(context([exit("out\r\n", 4, "gh: no\r\n")]).ctx, ["x"], 1));
  assert.ok(failed instanceof CalledProcessError);
  assert.deepEqual([failed.returncode, failed.stdout, failed.stderr], [4, "out\n", "gh: no\n"]);
  const killed = thrown(() => run(context([exit("", -9)]).ctx, ["x"], 1));
  assert.equal((killed as CalledProcessError).returncode, -9);
  // A signal node has no number for (SIGRTMIN) gives NaN; Python's returncode is -34 (F3).
  for (const outcome of [exit("{}", Number.NaN), exit(Uint8Array.from([0xff]), Number.NaN)])
    assert.throws(() => run(context([outcome]).ctx, ["x"], 1), Defer);
  for (const outcome of [exit(Uint8Array.from([0xff]), 1), exit("{}", 1, Uint8Array.from([0xc0]))])
    assert.ok(thrown(() => run(context([outcome]).ctx, ["x"], 1)) instanceof PyUnicodeError);
});

void test("run maps timeouts, spawn errors and arguments Python cannot pass", () => {
  for (const timeout of [15, new PyFloat(2.5)]) {
    const error = thrown(() => run(context([{ kind: "timeout" }]).ctx, ["x"], timeout));
    assert.ok(error instanceof TimeoutExpired);
    assert.equal(error.timeout, timeout);
  }
  const untimed = thrown(() => run(context([{ kind: "timeout" }]).ctx, ["x"], undefined));
  assert.equal((untimed as TimeoutExpired).timeout, 0);
  const strerror = (message: string) =>
    (thrown(() => run(context([{ kind: "error", message }]).ctx, ["x"], 1)) as PyOSError).strerror;
  assert.equal(strerror("spawnSync gh ENOENT"), "No such file or directory");
  assert.equal(strerror("spawnSync /x/gh EACCES"), "Permission denied");
  const unknown = [
    "spawnSync gh EMFILE",
    "spawnSync gh ENOENT now",
    "spawnSync ghENOENT",
    "bad file",
  ];
  for (const message of unknown)
    assert.throws(() => run(context([{ kind: "error", message }]).ctx, ["x"], 1), Defer);
  const nul = context([]);
  const error = thrown(() => run(nul.ctx, ["ok", "a\0b"], 1));
  assert.ok(error instanceof PyValueError);
  assert.equal(error.message, "embedded null byte");
  assert.throws(() => run(nul.ctx, ["\ud800", "a\0b"], 1), LandingInvariant);
  assert.equal(nul.seen.length, 0);
  assert.equal(run(context([exit("ok")]).ctx, ["\u{1f600}"], 1), "ok");
});

void test("run defers a timeout of zero or less without starting gh (F1)", () => {
  // CPython starts gh, then raises TimeoutExpired before it reads the output, or OSError when gh
  // cannot start; only a spawn tells the two apart (gh-path.process.test.ts runs both).
  for (const timeout of [0, new PyFloat(0), -1, new PyFloat(-0.5)]) {
    const none = context([]);
    assert.throws(() => run(none.ctx, ["x"], timeout), Defer);
    assert.equal(none.seen.length, 0);
  }
  assert.ok(thrown(() => run(context([]).ctx, ["a\0b"], 0)) instanceof PyValueError);
  const small = context([exit("{}")]);
  assert.equal(run(small.ctx, ["x"], new PyFloat(5e-324)), "{}");
  assert.equal(small.seen[0]?.timeoutMs, 1);
});

void test("run defers stdin, or a file gh reads that node and Python could see apart (F6)", () => {
  const asked: string[] = [];
  const plain = (path: string, cwd: string): boolean => {
    asked.push(`${path} in ${cwd}`);
    return path !== "link";
  };
  const attempt = (args: string[]) => {
    const { ctx, seen } = context([exit("ok")]);
    try {
      return [run({ ...ctx, plain }, ["api", ...args], 1), seen.length];
    } catch (error) {
      return [error instanceof Defer ? "defer" : error, seen.length];
    }
  };
  for (const args of [["--input", "-"], ["--input=-"], ["-F", "body=@-"], ["-Fbody=@-"]])
    assert.deepEqual(attempt(args), ["defer", 0], `stdin: ${args.join(" ")}`);
  assert.deepEqual(asked, [], "stdin defers without asking the port");
  // r2 R2b: `link` stands for a symlink to /dev/stdin, which `plainFile` refuses.
  for (const args of [
    ["--input", "link"],
    ["--input=link"],
    ["-F", "b=@link"],
    ["--field=k=@link"],
  ])
    assert.deepEqual(attempt(args), ["defer", 0], args.join(" "));
  assert.deepEqual(asked, ["link in /repo", "link in /repo", "link in /repo", "link in /repo"]);
  const reads = [
    ["--input", "body.json"],
    ["-F", "k=@body.json"],
  ];
  const other = [["--"], ["a-"], ["x=-"], ["-f", "x=a@b"], ["/dev/stdin"], ["--input"]];
  for (const args of [...reads, ...other])
    assert.deepEqual(attempt(args), ["ok", 1], args.join(" "));
  assert.deepEqual(asked.slice(4), ["body.json in /repo", "body.json in /repo"]);
});

void test("run defers a gh on PATH that node would hand to /bin/sh and Python would skip (F2)", () => {
  const probing = (kinds: Record<string, Launch>, env: Record<string, string>) => {
    const asked: string[][] = [];
    const probe = (path: string, cwd: string): Launch => {
      asked.push([path, cwd]);
      return kinds[path] ?? "missing";
    };
    const { ctx, seen } = context([exit("ok")], [0], probe);
    let result: unknown;
    try {
      result = run({ ...ctx, env }, ["x"], 1);
    } catch (error) {
      result = error instanceof Defer ? "defer" : error;
    }
    return [
      result,
      asked.map(([path, cwd]) => (cwd === "/repo" ? path : `${path} in ${cwd}`)),
      seen.length,
    ];
  };
  const path = { PATH: "/a:/b/::rel" };
  const every = ["/a/gh", "/b/gh", "gh", "rel/gh"];
  assert.deepEqual(probing({ "/a/gh": "runs", "/b/gh": "unsure" }, path), ["ok", ["/a/gh"], 1]);
  assert.deepEqual(probing({ "/a/gh": "denied", "/b/gh": "runs" }, path), [
    "ok",
    every.slice(0, 2),
    1,
  ]);
  assert.deepEqual(probing({ "/a/gh": "unsure", "/b/gh": "runs" }, path), ["defer", ["/a/gh"], 0]);
  assert.deepEqual(probing({ "/a/gh": "denied", gh: "unsure" }, path), [
    "defer",
    every.slice(0, 3),
    0,
  ]);
  assert.deepEqual(probing({ "rel/gh": "runs" }, path), ["ok", every, 1]);
  assert.deepEqual(
    probing({ "/a/gh": "denied" }, path),
    ["ok", every, 1],
    "exec reports the error",
  );
  assert.deepEqual(probing({ gh: "runs" }, { PATH: "" }), ["ok", ["gh"], 1]);
  assert.deepEqual(probing({}, {}), ["defer", [], 0], "node and Python search other default paths");
  const asked: string[] = [];
  const probe = (file: string): Launch => {
    asked.push(file);
    return "runs";
  };
  const ctx = context([exit("ok")], [0], probe).ctx;
  run(ctx, ["x"], 1, { PATH: "/other" });
  assert.deepEqual(asked, ["/other/gh"]);
});

void test("capped is Python's min(left, timeout): the deadline wins a tie", () => {
  const timeout = new PyFloat(1.5);
  assert.deepEqual(capped(10, undefined), new PyFloat(10));
  assert.deepEqual(capped(10, 15), new PyFloat(10));
  assert.equal(capped(20, 15), 15);
  assert.deepEqual(capped(15, 15), new PyFloat(15));
  assert.equal(capped(2, timeout), timeout);
  assert.deepEqual(capped(1.5, timeout), new PyFloat(1.5));
});

void test("_gh runs gh api under the deadline and reads one JSON object", () => {
  const { ctx, seen, reads } = context([exit('{"a":1}')], [99]);
  const data = gh(ctx, "ghe.example:8443", ["repos/o/r/pulls/7"], { timeout: 30, deadline: 100 });
  assert.equal(data.get("a"), 1);
  assert.deepEqual(seen[0]?.args, ["api", "--hostname", "ghe.example:8443", "repos/o/r/pulls/7"]);
  assert.equal(seen[0].timeoutMs, 1000);
  assert.equal(reads(), 1);
  const expired: [number, number][] = [
    [100, 100],
    [101, 100],
    [5, 0],
  ];
  for (const [now, deadline] of expired) {
    const late = context([], [now]);
    const error = thrown(() => gh(late.ctx, "h", ["x"], { deadline }));
    assert.equal((error as TimeoutExpired).timeout, 0);
    assert.equal(late.seen.length, 0);
  }
  for (const stdout of ["[]", '"s"', "null", "5"]) {
    const error = thrown(() => gh(context([exit(stdout)]).ctx, "h", ["x"]));
    assert.ok(error instanceof PyTypeError);
    assert.equal(error.message, "expected a GitHub JSON object");
  }
  assert.throws(() => gh(context([exit('{"a":1,"a":2}')]).ctx, "h", ["x"]), DupKeyError);
  const timed = context([exit("{}")]);
  gh(timed.ctx, "h", ["x"], { timeout: 30 });
  assert.equal(timed.seen[0]?.timeoutMs, 30_000);
  assert.equal(timed.reads(), 0);
});

const ask = (stdout: string, exposeErrors = true) =>
  graphql(context([exit(stdout)]).ctx, "h", "Q", [], { exposeErrors });

void test("_graphql sends typed variables and returns data", () => {
  const { ctx, seen } = context([exit('{"data":{"x":1}}')]);
  const variables = [
    ["owner", "o"],
    ["number", 7],
    ["flag", true],
    ["f", new PyFloat(1.5)],
    ["n", null],
  ] as const;
  assert.deepEqual(graphql(ctx, "h", "query { x }", variables), new Map([["x", 1]]));
  const sent = ["graphql", "-f", "query=query { x }", "-f", "owner=o", "-F", "number=7"];
  assert.deepEqual(seen[0]?.args.slice(3), [
    ...sent,
    "-F",
    "flag=True",
    "-f",
    "f=1.5",
    "-f",
    "n=None",
  ]);
  assert.equal(ask('{"data":null}'), null);
  for (const value of [2 ** 53, 2 ** 53 + 2, 1.5]) {
    const none = context([]);
    assert.throws(() => graphql(none.ctx, "h", "Q", [["number", value]]), Defer, "F7");
    assert.equal(none.seen.length, 0);
  }
  assert.equal((thrown(() => ask("{}")) as PyKeyError).message, "'data'");
});

void test("_graphql turns GraphQL errors into a rejection or an unknown outcome", () => {
  const outcome = (stdout: string, exposeErrors = true) => {
    const error = thrown(() => ask(stdout, exposeErrors));
    assert.ok(error instanceof GraphQLRejection || error instanceof QueueOutcomeUnknown);
    return [
      error.constructor.name,
      error.message,
      error instanceof GraphQLRejection && error.single,
    ];
  };
  const hidden = ["GraphQLRejection", "check GitHub GraphQL access and rerun land-check", true];
  assert.deepEqual(outcome('{"errors":[{"message":"m"}]}', false), hidden);
  const plain = thrown(() =>
    graphql(context([exit('{"errors":[{"message":"m"}]}')]).ctx, "h", "Q", []),
  );
  assert.equal((plain as GraphQLRejection).message, hidden[1]);
  assert.deepEqual(outcome('{"errors":"x"}', false), hidden);
  assert.deepEqual(outcome('{"errors":[{"message":"m\\n"}]}'), ["GraphQLRejection", "m\n", true]);
  const two = '{"errors":[{"message":"a"},{"message":"\\u001b[31mb"}],"data":{"x":null}}';
  assert.deepEqual(outcome(two), ["GraphQLRejection", "a; b", false]);
  const unknown = (text: string) => ["QueueOutcomeUnknown", text, false];
  const fallback = unknown("GitHub returned GraphQL errors");
  assert.deepEqual(outcome('{"errors":[{"message":"m"}],"data":{"x":1}}'), unknown("m"));
  assert.deepEqual(outcome('{"errors":[{"message":"m"}],"data":[]}'), unknown("m"));
  assert.deepEqual(outcome('{"errors":[{"message":"two\\nlines"}]}'), unknown("two lines"));
  assert.deepEqual(outcome('{"errors":[{"message":"m"},{"message":5}]}'), unknown("m"));
  assert.deepEqual(outcome('{"errors":[{"message":"m"},{}]}'), unknown("m"));
  assert.deepEqual(outcome('{"errors":[{"message":"m"},"x"]}'), unknown("m"));
  for (const errors of ['""', "[]", '{"message":"m"}', '[{"message":""}]', '[{"message":"  "}]'])
    assert.deepEqual(outcome(`{"errors":${errors}}`), fallback);
  assert.deepEqual(outcome('{"errors":[{"message":"a"},{"message":"  "}]}'), unknown("a;"));
});

void test("_gh_api and _graphql read and send ints past 2**53 exactly (B6m)", () => {
  const { ctx } = context([exit('{"n": 12345678901234567890, "m": [-9007199254740993]}')]);
  const data = gh(ctx, "h", ["repos/o/r/pulls/7"]);
  const n = data.get("n");
  assert.ok(n instanceof PyInt && n.value === 12345678901234567890n);
  assert.equal(
    pyStr(data.get("m") === undefined ? null : (data.get("m") as PyInt[])[0]),
    "-9007199254740993",
  );
  const asked = context([exit('{"data":{"x":1}}')]);
  graphql(asked.ctx, "h", "Q", [["number", n]]);
  assert.deepEqual(asked.seen[0]?.args.slice(-2), ["-F", "number=12345678901234567890"]);
});
