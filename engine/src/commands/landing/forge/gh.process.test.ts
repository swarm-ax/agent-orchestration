// Differential test of the gh transport and the check evidence against the Python oracle
// (cases.md F2, F3, Q4, Q10, Q16, Q23). The corpus is every gh call orch_landing's tests make
// (teed from their gh doubles), the live recorded calls, calibration ops that run real processes
// on both sides, and seeded generated outcomes: each way a run fails, bad bytes, duplicate keys,
// deadlines at and past expiry, GraphQL error lists, and check rollups.
import assert from "node:assert/strict";
import { test } from "node:test";

import fc from "fast-check";

import { PyFloat } from "./entry.ts";
import { b64, differential, dumps, live, replay, teed } from "./gh-harness.process.test.ts";

/** A small seeded generator; fast-check supplies the seeds. */
function generator(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
  };
  const pick = <T>(items: readonly T[]): T => items[Math.floor(next() * items.length)] as T;
  const maybe = <T>(odds: number, value: () => T): T | undefined =>
    next() < odds ? value() : undefined;
  return { next, pick, maybe };
}
type Gen = ReturnType<typeof generator>;

const f = (value: number) => new PyFloat(value);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const HOSTS = ["github.com", "ghe.example:8443", "forge.example"];
const ARGS = [
  ["repos/o/r/pulls/7"],
  ["repos/o/r/git/ref/heads/main"],
  ["-X", "PUT", "repos/o/r/pulls/7/merge", "-f", "sha=abc"],
  ["-H", "X-GitHub-Api-Version: 2026-03-10", "repos/o/r/stacks?pull_request=7"],
  ["repos/o/r/pulls/7", "-f", "a\0b"],
  ["repos/o/r/pulls/\u00e9\u2014"],
];
const TIMEOUTS = [null, null, 15, 30, f(0.001), f(0.5), f(2.25)];
// [deadline, clock]: none, 1 s left, none left, past, 15.0 s left (equal to the default), 30 s.
const DEADLINES = [
  [],
  [],
  [],
  [],
  [f(100), [f(99)]],
  [f(100), [f(100)]],
  [f(100), [f(130.5)]],
  [f(100), [f(85)]],
  [f(100), [f(70)]],
  [f(100.5), [f(100.25)]],
];
const BYTES = [[0xff], [0x7b, 0x7d, 0xff], [0xc0, 0xaf], [0xed, 0xa0, 0x80], [0xe2, 0x82]].map(
  (raw) => Uint8Array.from(raw),
);
const STDOUTS = [
  ["{}", '{"a":1}', '{"data":{"x":1}}', '{"data":null}', "[]", '"s"', "5", "null", "", "{"],
  [
    '{"a":1}\r\n',
    '{\r"a":1}',
    "\ufeff{}",
    '{"a":1,"a":2}',
    '{"a":{"b":1,"b":2}}',
    '{"a":NaN}',
    '{"a":1} x',
  ],
  [
    '{"n":12345678901234567890}',
    '{"a":"\\u00e9"}',
    '{"a":"\u00e9"}',
    '{"message":"Not Found","status":"404"}',
  ],
].flat();
const STDERRS = [
  "",
  "",
  "gh: Not Found (HTTP 404)\n",
  "hint: wait\n  - again\n",
  "gh: x\r\n",
  "\u00e9\n",
];
const NAMES = ["deploy", "test", "CI", "build", "lint", "a\u2014b", "  x  "];
const BAD_NAMES = ["", " ", "\t", "a\0", 5, null, false, 0, []];
const CONCLUSIONS = [
  [
    "SUCCESS",
    "NEUTRAL",
    "SKIPPED",
    "EXPECTED",
    "PENDING",
    "",
    "ACTION_REQUIRED",
    "CANCELLED",
    "ERROR",
  ],
  [
    "FAILURE",
    "STALE",
    "STARTUP_FAILURE",
    "TIMED_OUT",
    null,
    null,
    "BOGUS",
    "success",
    1,
    true,
    f(1.5),
    [],
    {},
  ],
].flat();
const MESSAGES = [
  "m",
  "Queue permission denied",
  'Required status check "CI" is expected.',
  "two\nlines",
  "",
  "  ",
  5,
];

const bytesOf = (gen: Gen): Uint8Array | string =>
  gen.next() < 0.06 ? gen.pick(BYTES) : gen.pick(STDOUTS);

/** One scripted run; only a run with a timeout can time out. */
function runOf(gen: Gen, timed: boolean, stdout: string | Uint8Array = bytesOf(gen)): unknown {
  const roll = gen.next();
  if (roll < 0.07 && timed) return { timeout: true };
  if (roll < 0.11)
    return { oserror: gen.next() < 0.03 ? "EMFILE" : gen.pick(["ENOENT", "EACCES"]) };
  const stderr = gen.next() < 0.03 ? Uint8Array.from([0xff]) : gen.pick(STDERRS);
  const exit = roll < 0.27 ? gen.pick([1, 2, 4, 127, -9]) : 0;
  return { exit, out: b64(stdout), err: b64(stderr) };
}

const field = (gen: Gen, odds: number, value: () => unknown): Record<string, unknown> => {
  const given = gen.maybe(odds, value);
  return given === undefined ? {} : { v: given };
};

function checkRun(gen: Gen): unknown {
  if (gen.next() < 0.05) return gen.pick(["x", 5, null, []]);
  const run: Record<string, unknown> = { __typename: gen.pick(["CheckRun", "StatusContext"]) };
  for (const key of ["name", "context", "conclusion", "state", "isRequired"]) {
    const pool: readonly unknown[] =
      key === "isRequired"
        ? [true, false, null, 1, "yes"]
        : key.length > 7 || key === "state"
          ? CONCLUSIONS
          : gen.next() < 0.9
            ? NAMES
            : BAD_NAMES;
    const given = field(gen, key === "name" ? 0.8 : 0.6, () => gen.pick(pool));
    if ("v" in given) run[key] = given.v;
  }
  return run;
}

const runs = (gen: Gen): unknown =>
  gen.next() < 0.06
    ? gen.pick([null, {}, "x"])
    : Array.from({ length: Math.floor(gen.next() * 5) }, () => checkRun(gen));

function graphqlResponse(gen: Gen): string {
  const message = () => (gen.next() < 0.1 ? {} : { message: gen.pick(MESSAGES) });
  const errors = gen.pick([
    undefined,
    undefined,
    undefined,
    undefined,
    [],
    [message()],
    [message(), message()],
    ["x"],
    { message: "m" },
    null,
  ]);
  const data = gen.pick([
    undefined,
    null,
    {},
    { x: null },
    { x: 1 },
    { repository: { pullRequest: null } },
    [],
  ]);
  const body = {
    ...(errors === undefined ? {} : { errors }),
    ...(data === undefined ? {} : { data }),
  };
  return gen.next() < 0.04 ? '{"data":null,"data":{}}' : dumps(body);
}

function rollup(gen: Gen): string {
  const heads = [HEAD, HEAD, HEAD.toUpperCase(), "abc", "f".repeat(64), "e".repeat(40), 5, null];
  const head = gen.maybe(0.95, () => gen.pick(heads));
  const body = {
    ...(head === undefined ? {} : { headRefOid: head }),
    ...field(gen, 0.95, () => runs(gen)),
  };
  return dumps(body).replace('"v":', '"statusCheckRollup":');
}

/** One seed's ops: a `_gh` call, a GraphQL call, a check evidence read and a check list. */
function generatedOps(seed: number): unknown[] {
  const gen = generator(seed);
  const [deadline, clock] = gen.pick(DEADLINES);
  const timing = { timeout: gen.pick(TIMEOUTS), ...(deadline ? { deadline, clock } : {}) };
  const timed = timing.timeout !== null || deadline !== undefined;
  const host = gen.pick(HOSTS);
  const args = gen.next() < 0.004 ? ["repos/o/r/pulls/\ud800"] : gen.pick(ARGS);
  const vars = [
    ["owner", "o"],
    ["name", gen.next() < 0.04 ? "a\0b" : "r"],
    ["number", gen.pick([7, 0])],
    ...(gen.next() < 0.3 ? [["cursor", gen.pick(["MTc", true, f(1.5), null])]] : []),
  ];
  return [
    ["_gh", { host, args, ...timing, runs: [runOf(gen, timed)] }],
    [
      "_graphql",
      {
        host,
        query: gen.pick(["query { viewer { login } }", "q\n  x"]),
        vars,
        expose: gen.next() < 0.5,
        ...timing,
        runs: [runOf(gen, timed, graphqlResponse(gen))],
      },
    ],
    [
      "github_check_evidence",
      {
        item: ["7", "github.com/o/r"],
        head: HEAD,
        ...(deadline ? { deadline, clock } : {}),
        runs: [runOf(gen, true, rollup(gen))],
      },
    ],
    ["_normalize_checks", { runs_json: dumps(runs(gen)), require: gen.next() < 0.3 }],
  ];
}

// Real processes on both sides: each stdout kind, a CRLF stderr, a signal, a bad stderr byte, a
// missing and an unexecutable gh, a NUL argument, and every live call.
const calibration = [
  ...[...STDOUTS.filter((stdout) => !stdout.includes("1234567890123")), ...BYTES].map((stdout) => [
    "_gh",
    { host: "github.com", args: ["x"], runs: [{ exit: 0, out: b64(stdout), err: "" }], real: true },
  ]),
  ...[
    [1, "gh: x\r\ny\r"],
    [-9, "killed"],
    [0, Uint8Array.from([0xff])],
    [4, ""],
  ].map(([exit, stderr]) => [
    "_gh",
    {
      host: "h",
      args: ["x"],
      runs: [{ exit, out: b64("{}"), err: b64(stderr as string) }],
      real: true,
    },
  ]),
  ...["ENOENT", "EACCES"].map((oserror) => [
    "_gh",
    { host: "h", args: ["x"], runs: [{ oserror }], real: true },
  ]),
  ["_gh", { host: "h", args: ["a\0b"], runs: [{ exit: 0, out: b64("{}"), err: "" }], real: true }],
  ...live.flatMap((call) => replay(call, true)),
];

void test("recorded and real gh calls match the Python oracle", () => {
  const recorded = [
    ...calibration,
    ...live.flatMap((call) => replay(call, false)),
    ...teed.flatMap((call) => replay(call, false)),
  ];
  const { reached } = differential(recorded, []);
  reached('_gh ["raise","OSError"', 2);
  reached('_gh ["raise","UnicodeDecodeError"', 5);
  reached('github_check_evidence ["ok",["l",[["l",[["d"', 2);
});

void test("generated gh outcomes match the Python oracle", () => {
  const generated = fc.sample(fc.integer(), { numRuns: 900, seed: 617_72 }).flatMap(generatedOps);
  const { deferred, reached } = differential([], generated);
  assert.ok(generated.length >= 3000, `${generated.length} generated ops`);
  assert.ok(deferred < generated.length * 0.05, `${deferred} of ${generated.length} deferred`);
  const raises = ["CalledProcessError", "TimeoutExpired", "OSError", "JSONDecodeError"];
  for (const cls of [...raises, "_DupKeyError", "UnicodeDecodeError", "ValueError", "TypeError"])
    reached(`_gh ["raise","${cls}"`, 10);
  reached('_gh ["ok",["d"', 100);
  for (const cls of ["_GraphQLRejection", "QueueOutcomeUnknown", "KeyError"])
    reached(`_graphql ["raise","${cls}"`, 20);
  reached('_graphql ["ok"', 50);
  const reasons = ["invalid gh check response", "invalid PR head", "stale head", "gh exit"];
  for (const reason of [
    ...reasons,
    "gh timed out after 0 seconds",
    "gh timed out after 1",
    "cannot run gh",
  ])
    reached(`github_check_evidence ["ok",["l",[["l",[]],["s","${reason}`, 5);
  reached('github_check_evidence ["ok",["l",[["l",[["d"', 20);
  for (const cls of ["ValueError", "KeyError", "TypeError", "UnknownRequiredChecks"])
    reached(`_normalize_checks ["raise","${cls}"`, 10);
  reached('_normalize_checks ["ok",["l",[["d"', 100);
});
