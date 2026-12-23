// Differential test of `_landing_forge_call` and the executable adapter against the Python oracle
// (cases.md F8.1-F8.14, Q17, Q18). The corpus is every distinct call orch_landing's tests make,
// recorded with its gh and adapter runs, and seeded generated calls: adapter answers a forge may
// garble, failed, timed out and unrunnable adapters, deadlines, `--forge-state` files, attestations,
// GitHub requests built from moved ranges, and the redaction of adapter errors.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import fc from "fast-check";

import {
  get,
  isDict,
  landingForgeCall,
  LandingRetry,
  PyFloat,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyValueError,
  RecoverableError,
  redactSecretValues,
} from "./entry.ts";
import type { PyJson, PyObject } from "./entry.ts";
import {
  b64,
  differential,
  dumps,
  generator,
  list,
  str,
  timing,
} from "./gh-harness.process.test.ts";
import type { Extra, Fn, Gen } from "./gh-harness.process.test.ts";

const PYTHON = String.raw`
pf = orch._sibling_module("orch_landing_preflight")

def landing_forge_call(s):
    base.subprocess, base.time = landing.subprocess, landing.time
    if s.get("home") is not None:
        os.environ["HOME"] = s["home"]
    a, seen = types.SimpleNamespace(**s["a"]), []
    def hook(name):
        mode = s.get(name)
        def call(*args):
            seen.append([name, *args])
            if mode == "raise": raise landing.LandingRetry(f"{name} held")
            if mode == "key": raise KeyError(name)
        return call if mode else None
    try:
        result = pf._landing_forge_call(
            orch, a, s["operation"], s.get("current"), attestation=s.get("attestation"),
            recover_queue=bool(s.get("recover")), verify_base=hook("verify"), merge_queue_checks=s.get("mqc"),
            pending_checks=tuple(s.get("pending") or ()), timeout=s.get("timeout"), deadline=s.get("deadline"),
            before_mutate=hook("before"))
    except ValueError as exc:
        recovery = vars(a).get("_landing_recovery")
        if recovery is None or type(exc) is not ValueError: raise
        raise ValueError(f"{exc}; recovery {recovery}") from None
    finally:
        os.environ.pop("HOME", None)
    return [result, seen]

FNS["_landing_forge_call"] = landing_forge_call
FNS["redact_secret_values"] = lambda s: orch._ledger.redact_secret_values(s["text"])
`;

const root = resolve(import.meta.dirname, "../../../../..");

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

/** `open(path)`: a file the test wrote, relative paths from the oracle's cwd. */
function readFile(path: string): Uint8Array {
  try {
    return readFileSync(resolve(root, path));
  } catch (error) {
    throw new PyOSError(error instanceof Error ? error.message : String(error));
  }
}

const FNS = new Map<string, Fn>([
  [
    "_landing_forge_call",
    (s, ctx) => {
      const seen: PyJson[] = [];
      const current = get(s, "current") ?? null;
      const home = get(s, "home");
      const ports = { gh: ctx, readFile, home: typeof home === "string" ? home : undefined };
      const a = Object.fromEntries(get(s, "a") as PyObject);
      try {
        const result = landingForgeCall(
          ports,
          a,
          str(get(s, "operation")),
          isDict(current) ? current : null,
          {
            ...timing(s),
            attestation: get(s, "attestation") ?? null,
            recoverQueue: get(s, "recover") === true,
            mergeQueueChecks: get(s, "mqc") ?? null,
            pendingChecks: list(get(s, "pending")).map(str),
            verifyBase: hook(s, "verify", seen),
            beforeMutate: hook(s, "before", seen),
          },
        );
        return [result, seen];
      } catch (error) {
        if (error instanceof RecoverableError)
          throw new PyValueError(`${error.message}; recovery ${error.recovery}`);
        throw error;
      }
    },
  ],
  ["redact_secret_values", (s) => redactSecretValues(str(get(s, "text")))],
]);
const EXTRA: Extra = { python: PYTHON, fns: FNS };

const f = (value: number) => new PyFloat(value);
const HEAD = "0123456789abcdef0123456789abcdef01234567";
const BASE = "b".repeat(40);
const ADAPTER = "/opt/forge/adapter";
const TARGET = "forge.example/team/example#7";
const GITHUB = "github.com/o/r#7";
const scratch = mkdtempSync(join(realpathSync.native(tmpdir()), "forge-call-"));
after(() => rmSync(scratch, { recursive: true, force: true }));
let files = 0;
/** A `--forge-state` file holding `content`, at a new path under the scratch directory. */
function stateFile(content: string | Uint8Array): string {
  const path = join(scratch, `state-${files++}.json`);
  writeFileSync(path, content);
  return path;
}

const recorded = list(
  get(
    pyJsonLoads(
      readFileSync(new URL("fixtures/landing-forge-calls.json", import.meta.url), "utf8"),
    ) as PyObject,
    "calls",
  ),
).filter(isDict);

/** A recorded call, as recorded and (for a GitHub queue) with `verify_base` flipped. */
function replayCall(call: PyObject): unknown[] {
  const runs = list(get(call, "runs")).map((run) => {
    const outcome = get(run as PyObject, "outcome") as PyObject;
    if (outcome.has("timeout")) return { timeout: get(outcome, "timeout") };
    const [out, err] = [str(get(outcome, "stdout")), str(get(outcome, "stderr"))];
    return { exit: get(outcome, "exit"), out: b64(out), err: b64(err) };
  });
  const a = Object.fromEntries(get(call, "a") as PyObject);
  const state = get(call, "state");
  if (typeof state === "string") a["forge_state"] = stateFile(state);
  const left = get(call, "left") ?? null;
  const spec = {
    operation: get(call, "operation"),
    a,
    current: get(call, "current") ?? null,
    attestation: get(call, "attestation") ?? null,
    recover: get(call, "recover") === true,
    mqc: get(call, "mqc") ?? null,
    pending: get(call, "pending") ?? [],
    timeout: get(call, "timeout") ?? null,
    ...(left === null ? {} : { deadline: left, clock: [f(0)] }),
    before: get(call, "before") === true ? "record" : null,
    runs,
  };
  const verify = get(call, "verify") === true;
  const queue = a["adapter"] === "github" && get(call, "operation") === "queue";
  const flips = queue ? [verify, !verify] : [verify];
  return flips.map((given) => [
    "_landing_forge_call",
    { ...spec, verify: given ? "record" : null },
  ]);
}

/** A seeded op's picks; `odd` keeps a clean op (half of them) mostly on the happy path. */
interface Draw extends Gen {
  odd: (odds: number) => boolean;
}

/** `value` mostly, else one of `others`. */
const mostly = (gen: Draw, odds: number, value: unknown, others: readonly unknown[]): unknown =>
  gen.odd(odds) ? gen.pick(others) : value;

/** Drops each key with a small chance, so every subscript meets a missing field. */
const garble = (gen: Draw, value: Record<string, unknown>): Record<string, unknown> =>
  Object.fromEntries(Object.entries(value).filter(() => !gen.odd(0.015)));

const ISSUES = [
  [],
  ["forge.example/team/example#3"],
  ["forge.example/team/example#3", "forge.example/team/example#3", "forge.example/a/b#1"],
  ["#3"],
  ["forge.example/team/example#3", 5],
  "forge.example/team/example#3",
  null,
  { "forge.example/team/example#3": 1 },
];

/** A live range an adapter returns: the five fields and the optional facts, each maybe garbled. */
function rangeOf(gen: Draw, target: string, attestation: unknown): Record<string, unknown> {
  const github = target.startsWith("github.com/");
  const repo = target.slice(0, target.indexOf("#"));
  const range: Record<string, unknown> = {
    repo: mostly(gen, 0.06, github ? gen.pick([repo, "GitHub.com/O/R"]) : repo, [
      "",
      5,
      "a b",
      "x\u00a0y",
    ]),
    target: mostly(gen, 0.05, github ? gen.pick([target, "GITHUB.COM/O/R#7"]) : target, [
      "forge.example/team/example#8",
      null,
      "github.com/O/R#07",
    ]),
    base: mostly(gen, 0.05, BASE, [BASE.toUpperCase(), "b".repeat(39), "c".repeat(64), 7]),
    base_ref: mostly(gen, 0.05, "main", ["", "release 1", "main\n", ["main"]]),
    head: mostly(gen, 0.05, HEAD, [HEAD.slice(1), null]),
  };
  for (const [key, values] of [
    ["draft", [false, true, null, "yes"]],
    ["checks", [[], { CI: "passed" }]],
    ["merge_queue", [true, false, null, "true", 1]],
    ["linked_issues", ISSUES],
    ["body", ["Closes #3", 5]],
  ] as const)
    if (gen.odd(0.25)) range[key] = gen.pick<unknown>(values);
  if (gen.odd(0.03)) range[gen.pick(["extra", "attestation_note", "Repo"])] = 1;
  if (attestation !== null) {
    const echoed = mostly(gen, 0.1, attestation, [{}, null, { review: "other" }, [attestation]]);
    if (!gen.odd(0.05)) range["attestation"] = echoed;
  }
  return garble(gen, range);
}

const PENDING = "GraphQL: Required status checks are pending (enqueuePullRequest)\n";
const STDERR = [
  "",
  "boom\n",
  PENDING,
  "HTTP 422: Required status check CI is expected\n",
  "HTTP 404: Not Found\n",
  "HTTP 502\nHTTP 422\n",
  "token=abc123 failed\n",
  "fetch https://user:hunter2@forge.example/x failed\n",
  "auth: Bearer ghp_abcdefghijklmnop rejected\n",
  'password="a b" api_key=xyz\n',
  "\x1b[31mred\x1b[0m  spaced\tout\n",
  "Required status checks are pending — retry\n",
];

/** An adapter's answer to `operation`: its JSON mostly, else a failure or garbage. */
function adapterRun(gen: Draw, body: string, effect: boolean, timed: boolean): unknown {
  if (gen.odd(0.06) && timed) return { timeout: true };
  if (gen.odd(0.03)) return { oserror: gen.pick(["ENOENT", "EACCES"]) };
  if (gen.odd(effect ? 0.35 : 0.08)) {
    const out = gen.pick(["", body, dumps({ data: { x: 1 }, errors: [{ message: "x" }] })]);
    return { exit: gen.pick([1, 2, 3]), out: b64(out), err: b64(gen.pick(STDERR)) };
  }
  const garbage = ["", "{", "[1]", '"text"', "7", '{"a":1,"a":2}', "\ufeff{}", "NaN"];
  // A status or read past 2**53, which Python reads exactly.
  garbage.push('{"status":"pending","n":12345678901234567890}', "[-9007199254740993]");
  if (gen.odd(0.06)) return { exit: 0, out: b64(gen.pick(garbage)), err: "" };
  if (gen.odd(0.02)) return { exit: 0, out: b64(new Uint8Array([0x7b, 0xff, 0x7d])), err: "" };
  if (gen.odd(0.02)) return { exit: 0, out: b64(body), err: b64(new Uint8Array([0xff])) };
  return { exit: 0, out: b64(body), err: "" };
}

const ATTESTATIONS = [
  null,
  { review: "approved", head: HEAD },
  {},
  { review: "approved", score: f(1.5), tags: ["a", "é", "\u{1f600}"], nested: { b: 2, a: 1 } },
  { "2": "x", b: [true, null], small: f(1e-7) },
];

/** A seeded executable adapter call: the namespace, the range so far, and the adapter's run. */
function executableOp(gen: Draw): unknown[] {
  const operation = gen.pick(["read", "read", "read", "status", "queue", "queue", "merge"]);
  const target = gen.odd(0.15) ? GITHUB : TARGET;
  const effect = operation === "queue" || operation === "merge";
  const attestation = operation === "read" ? gen.pick(ATTESTATIONS) : null;
  const adapter = mostly(gen, 0.04, ADAPTER, [
    "adapter",
    "/opt/forge/../adapter",
    "/opt/forge//adapter",
    "",
    null,
    "/opt/\u0000a",
  ]);
  const a = {
    target: mostly(gen, 0.03, target, [null, ""]),
    adapter,
    forge_state: null,
    operation: gen.pick(["merge", "queue", null]),
    receipt: gen.pick([null, null, "receipt.json"]),
    write_receipt: null,
  };
  const live = {
    repo: target.slice(0, target.indexOf("#")),
    base: BASE,
    base_ref: "main",
    head: HEAD,
  };
  const current =
    operation === "read" && !gen.odd(0.1)
      ? null
      : garble(gen, { ...live, decision: "land", linked_issues: [] });
  const body = dumps(rangeOf(gen, target, attestation));
  const deadline = gen.pick([
    {},
    {},
    {},
    { deadline: f(100), clock: [f(99.5)] },
    { deadline: f(100), clock: [f(100)] },
  ]);
  const pending = gen.pick([[], [], ["CI"], ["CI", "lint"]]);
  const real = gen.odd(0.02);
  const timeout = gen.pick([null, null, 5, f(2.5)]);
  const run = adapterRun(gen, body, effect, timeout !== null || "deadline" in deadline);
  return [
    "_landing_forge_call",
    {
      operation,
      a,
      current,
      attestation,
      recover: gen.odd(0.4),
      pending,
      timeout,
      ...deadline,
      runs: [run],
      ...(real && isPlain(run) ? { real: true } : {}),
    },
  ];
}

const isPlain = (run: unknown): boolean => typeof run === "object" && run !== null && "exit" in run;

/** A `--forge-state` call: the file the namespace names holds a range, garbage, or nothing. */
function stateOp(gen: Draw): unknown[] {
  const target = gen.odd(0.2) ? GITHUB : TARGET;
  const operation = gen.pick(["read", "read", "read", "status", "queue"]);
  const range = dumps(rangeOf(gen, target, null));
  const big = '{"status":"pending","n":12345678901234567890}';
  const content = gen.pick([range, range, range, "", "{", "\ufeff{}", '{"a":1,"a":2}', "[]", big]);
  let path = gen.odd(0.03) ? join(scratch, "nul\u0000.json") : stateFile(content);
  if (gen.odd(0.04)) path = join(scratch, "missing.json");
  if (gen.odd(0.03)) path = scratch;
  if (gen.odd(0.03)) path = stateFile(new Uint8Array([0x7b, 0xff, 0x7d]));
  let home: string | undefined;
  if (gen.odd(0.05)) {
    home = join(scratch, `home-${files++}`);
    mkdirSync(home);
    writeFileSync(join(home, "state.json"), content);
    path = gen.pick(["~/state.json", "~"]);
  }
  const a = {
    target,
    forge_state: path,
    adapter: gen.pick([null, ADAPTER, "github"]),
    operation: gen.pick(["merge", null]),
    receipt: null,
    write_receipt: gen.pick([null, "receipt.json"]),
  };
  const current = {
    repo: target.slice(0, target.indexOf("#")),
    base: BASE,
    base_ref: "main",
    head: HEAD,
  };
  return [
    "_landing_forge_call",
    {
      operation,
      a,
      current: operation === "read" ? null : current,
      ...(home === undefined ? {} : { home }),
      runs: [],
    },
  ];
}

/** A recorded GitHub queue or status call with the range it compares moved. */
function githubOp(gen: Draw, calls: readonly PyObject[]): unknown[] {
  const call = gen.pick(calls);
  const [op, spec] = replayCall(call)[0] as [string, Record<string, unknown>];
  const current = new Map(spec["current"] as PyObject);
  if (gen.odd(0.5)) current.set("linked_issues", gen.pick(ISSUES) as PyJson);
  if (gen.odd(0.2)) current.delete("linked_issues");
  if (gen.odd(0.2)) current.set("decision", gen.pick(["queued", "land", null, ["queued"]]));
  if (gen.odd(0.1)) current.delete(gen.pick(["decision", "repo", "head"]));
  if (gen.odd(0.2)) current.set("enqueued_at", gen.pick([null, "2026-01-01T00:00:00Z", 5]));
  const a = {
    ...(spec["a"] as Record<string, unknown>),
    operation: gen.pick(["merge", null, "queue"]),
  };
  const mqc = gen.pick([null, "", "auto", "in-queue", "before-enqueue", ["x"]]);
  return [
    op,
    {
      ...spec,
      a,
      current,
      mqc,
      verify: gen.pick(["record", null, "raise"]),
      before: gen.pick(["record", null, "key"]),
    },
  ];
}

const WORDS = [
  "token",
  "password",
  "pwd",
  "secret",
  "api-key",
  "API_KEY",
  "credential",
  "auth",
  "Cookie",
  "session",
  "x",
];
/** Adapter error text that may carry secrets in each spelling the redaction knows. */
function redactOp(gen: Draw): unknown[] {
  const parts = Array.from({ length: 1 + Math.floor(gen.next() * 4) }, () =>
    gen.pick([
      `${gen.pick(WORDS)}${gen.pick(["=", ": ", ":", " = "])}${gen.pick(["abc", '"q u"', "'s q'", "bearer x", "Basic  y", '"open'])}`,
      `https://${gen.pick(["u", "user.name"])}:${gen.pick(["p", "p@ss"])}@host/path`,
      `${gen.pick(["ghp_", "github_pat_", "sk-", "xoxb-", "AKIA", "gho_"])}${"A1b_-".repeat(gen.pick([1, 2, 3]))}`,
      gen.pick(["failed", "my_token_name=1", "x.secret-y='z'", "word—dash", "a:b", "=", "ok."]),
    ]),
  );
  return ["redact_secret_values", { text: parts.join(gen.pick([" ", "", ", "])) }];
}

const githubCalls = recorded.filter((call) => {
  const a = get(call, "a") as PyObject;
  const operation = get(call, "operation");
  return get(a, "adapter") === "github" && (operation === "queue" || operation === "status");
});

/** One seeded op; half of them clean. */
function generatedOp(seed: number): unknown[] {
  const gen = generator(seed);
  const noise = gen.next() < 0.5 ? 0.1 : 1;
  const draw: Draw = { ...gen, odd: (odds) => gen.next() < odds * noise };
  const kind = gen.next();
  if (kind < 0.1) return redactOp(draw);
  if (kind < 0.22) return githubOp(draw, githubCalls);
  if (kind < 0.32) return stateOp(draw);
  return executableOp(draw);
}

const raising = (fn: string, cls: string, text = ""): string =>
  `${fn} ${JSON.stringify(["raise", cls, text]).slice(0, -2).slice(0, 70)}`;

void test("recorded forge calls match the Python oracle", () => {
  const { reached } = differential(recorded.flatMap(replayCall), [], EXTRA);
  reached('_landing_forge_call ["ok",["l",[["d"', 60);
  reached('_landing_forge_call ["ok",["l",[["n"]', 5);
});

void test("generated forge calls match the Python oracle", () => {
  const generated = fc.sample(fc.integer(), { numRuns: 3200, seed: 617_85 }).map(generatedOp);
  const { deferred, reached } = differential([], generated, EXTRA);
  assert.ok(deferred < generated.length * 0.05, `${deferred} of ${generated.length} deferred`);
  reached('_landing_forge_call ["ok",["l",[["d"', 200);
  reached('_landing_forge_call ["ok",["l",[["n"]', 50);
  reached('redact_secret_values ["ok",["s"', 250);
  const fn = "_landing_forge_call";
  for (const text of [
    "make the forge adapter return a canonical repo",
    "make the forge adapter return linked_issues",
    "verify the live review attestation",
    "supply a readable --forge-state JSON file",
    "forge adapter read timed out",
    "forge adapter status timed out",
    "check the forge adapter's read operation",
    "check the forge adapter's status operation",
  ])
    reached(raising(fn, "ValueError", text), 3);
  for (const cls of ["LandingRetry", "QueueOutcomeUnknown"])
    for (const op of ["queue", "merge"]) reached(raising(fn, cls, `forge adapter ${op} failed`), 3);
  reached(raising(fn, "PendingRequiredChecks", "wait for required checks"), 20);
  reached(raising(fn, "KeyError"), 3);
  reached(raising(fn, "TypeError"), 3);
});
