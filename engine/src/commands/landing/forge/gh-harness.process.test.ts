// Shared harness for the gh transport, status snapshot and adapter differential tests (cases.md
// F2-F8, Q4, Q10, Q15-Q18, Q23): the Python oracle, the TS runner and the comparison. Both sides replace
// the process and the clock: Python's `subprocess.run` by a fake that decodes with CPython's own
// `Popen._translate_newlines` and raises what `run(check=True)` raises, the TS `Exec` port by a
// fake that returns the same bytes. Ops marked `real` run real processes on both sides instead (a child that prints the
// bytes, or a missing or unexecutable gh).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import type { Exec } from "../../../core/git-exec.ts";
import { spawnExec } from "../../../core/git-node.ts";
import { Defer } from "../../review/report-text.ts";
import {
  baseTipOidFromGraphql,
  CalledProcessError,
  checkContexts,
  DupKeyError,
  FailedRequiredChecks,
  get,
  gh,
  githubCheckEvidence,
  githubClosingIssues,
  graphql,
  GraphQLRejection,
  isDict,
  isList,
  JsonDecodeError,
  LandingRetry,
  normalizeChecks,
  PendingRequiredChecks,
  policyBlobOidFromGraphql,
  PyAttributeError,
  PyFloat,
  PyInt,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  statusSnapshot,
  TimeoutExpired,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { GhContext, PyJson, PyObject, Seconds } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
// A child that writes base64 stdout and stderr, then exits with the code (a negative one kills
// itself with that signal).
const CHILD =
  "import base64,os,sys;o,e,rc=sys.argv[1:4];sys.stdout.buffer.write(base64.b64decode(o));" +
  "sys.stderr.buffer.write(base64.b64decode(e));sys.stdout.flush();sys.stderr.flush();" +
  "rc=int(rc);os.kill(os.getpid(),-rc) if rc<0 else sys.exit(rc)";
const reference = String.raw`
import base64, errno, json, math, os, subprocess, sys, tempfile, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
landing = orch._sibling_module("orch_landing")
base = orch._sibling_module("orch_landing_base")
REAL, CHILD, BASE = subprocess.run, sys.argv[1], dict(os.environ)
UNRUNNABLE = os.path.join(tempfile.mkdtemp(), "gh")
open(UNRUNNABLE, "w").close()

class Clock:
    def __init__(self, ticks): self.ticks, self.calls = list(ticks), 0
    def monotonic(self):
        self.calls += 1
        return float(self.ticks.pop(0) if len(self.ticks) > 1 else self.ticks[0])

class Gh:
    def __init__(self, runs, real): self.runs, self.real, self.calls = list(runs), real, []
    def __call__(self, argv, **kw):
        t, env = kw.get("timeout"), kw.get("env") or BASE
        diff = {k: v for k, v in env.items() if BASE.get(k) != v}
        for arg in argv:  # fork_exec converts each argument before it spawns: fsencode, NUL check
            if b"\0" in os.fsencode(arg):
                raise ValueError("embedded null byte")
        call = [list(argv), None if t is None else math.ceil(t * 1000), diff]
        self.calls.append(call if kw.get("input") is None else [*call, kw["input"]])
        out = self.runs.pop(0)
        if "timeout" in out:
            raise subprocess.TimeoutExpired(argv, t)
        if self.real:
            if "oserror" in out:
                return REAL([{"ENOENT": "/nonexistent/gh", "EACCES": UNRUNNABLE}[out["oserror"]], *argv[1:]], **kw)
            return REAL([sys.executable, "-c", CHILD, out["out"], out["err"], str(out["exit"]), *argv[1:]], **kw)
        if "oserror" in out:
            code = getattr(errno, out["oserror"])
            raise OSError(code, os.strerror(code))
        read = lambda b: subprocess.Popen._translate_newlines(None, base64.b64decode(b), "utf-8", "strict")
        stdout, stderr = read(out["out"]), read(out["err"])
        if out["exit"]:
            raise subprocess.CalledProcessError(out["exit"], argv, output=stdout, stderr=stderr)
        return subprocess.CompletedProcess(argv, 0, stdout, stderr)

FNS = {
    "_gh": lambda s: landing._gh(s["host"], *s["args"], timeout=s.get("timeout"), deadline=s.get("deadline")),
    "_graphql": lambda s: landing._graphql(s["host"], s["query"], expose_errors=s["expose"],
                                           timeout=s.get("timeout"), deadline=s.get("deadline"), **dict(s["vars"])),
    "github_check_evidence": lambda s: landing.github_check_evidence(
        types.SimpleNamespace(item_id=s["item"][0], repo=s["item"][1]), s["head"], deadline=s.get("deadline")),
    "_normalize_checks": lambda s: landing._normalize_checks(json.loads(s["runs_json"]), require_is_required=s["require"]),
    "_status_snapshot": lambda s: landing._status_snapshot(
        s["host"], s["slug"], s["number"], s.get("cursor"), include_checks=s["checks"], policy_ref=s.get("policy"),
        timeout=s.get("timeout"), deadline=s.get("deadline")),
    "github_closing_issues": lambda s: landing.github_closing_issues(
        s["target"], expected_head=s.get("head"), expected_base_ref=s.get("base"),
        timeout=s.get("timeout"), deadline=s.get("deadline")),
    "_check_contexts": lambda s: landing._check_contexts(json.loads(s["pull_json"])),
    "policy_blob_oid_from_graphql": lambda s: base.policy_blob_oid_from_graphql(json.loads(s["repo_json"])),
    "base_tip_oid_from_graphql": lambda s: base.base_tip_oid_from_graphql(json.loads(s["repo_json"])),
}

def enc(v):
    if v is None: return ["n"]
    if v is True or v is False: return ["b", v]
    if isinstance(v, int): return ["i", str(v)]
    if isinstance(v, float): return ["f", repr(v)]
    if isinstance(v, str): return ["s", v]
    if isinstance(v, (list, tuple)): return ["l", [enc(x) for x in v]]
    if isinstance(v, dict): return ["d", [[k, enc(x)] for k, x in v.items()]]
    return ["?", type(v).__name__]

def attrs(exc):
    if isinstance(exc, subprocess.CalledProcessError): return enc([exc.returncode, exc.stdout, exc.stderr])
    if isinstance(exc, subprocess.TimeoutExpired): return enc(exc.timeout)
    if isinstance(exc, OSError): return enc(exc.strerror)
    if isinstance(exc, landing._GraphQLRejection): return enc(exc.single)
    if isinstance(exc, landing.UnknownRequiredChecks): return enc(exc.command)
    if isinstance(exc, (landing.PendingRequiredChecks, landing.FailedRequiredChecks)): return enc([exc.head, exc.names])
    return ["n"]

def run(op):
    fn, spec = op
    clock, fake = Clock(spec.get("clock") or [0.0]), Gh(spec.get("runs") or [], spec.get("real", False))
    landing.time = types.SimpleNamespace(monotonic=clock.monotonic)
    landing.subprocess = types.SimpleNamespace(run=fake, CalledProcessError=subprocess.CalledProcessError,
                                               TimeoutExpired=subprocess.TimeoutExpired, SubprocessError=subprocess.SubprocessError)
    try:
        result = ["ok", enc(FNS[fn](spec))]
    except Exception as exc:
        result = ["raise", "OSError" if isinstance(exc, OSError) else type(exc).__name__, str(exc), attrs(exc)]
    return [*result, fake.calls, clock.calls, len(fake.runs)]

exec(sys.argv[2])  # the caller's own FNS
print(json.dumps([run(op) for op in json.loads(sys.stdin.read())]))
`;

const BASE_ENV = { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" };

function python(text: string, extra: string): unknown[] {
  const result = spawnSync("python3", ["-c", reference, CHILD, extra], {
    cwd: root,
    encoding: "utf8",
    env: BASE_ENV,
    input: text,
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

export const str = (value: PyJson | undefined): string => {
  assert.equal(typeof value, "string", JSON.stringify(value));
  return value as string;
};
export const list = (value: PyJson | undefined): readonly PyJson[] => (isList(value) ? value : []);
const seconds = (value: PyJson | undefined): Seconds | undefined =>
  typeof value === "number" || value instanceof PyFloat ? value : undefined;
export const instant = (value: PyJson | undefined): number | undefined => {
  const given = seconds(value);
  return given instanceof PyFloat ? given.value : given;
};
const bytes = (value: PyJson | undefined): Uint8Array => Buffer.from(str(value), "base64");
export const timing = (
  s: PyObject,
): { timeout: Seconds | undefined; deadline: number | undefined } => ({
  timeout: seconds(get(s, "timeout")),
  deadline: instant(get(s, "deadline")),
});
export const loaded = (s: PyObject, key: string): PyJson => pyJsonLoads(str(get(s, key)));
const unrunnable = join(mkdtempSync(join(realpathSync.native(tmpdir()), "gh-process-")), "gh");
writeFileSync(unrunnable, "", { mode: 0o644 });
// Each test file that imports this harness makes its own; none may outlive its process.
process.on("exit", () => rmSync(dirname(unrunnable), { recursive: true, force: true }));

/** What Python's fakes raise when they run out of scripted outcomes: `IndexError`. */
export class Exhausted extends Error {}

/** The fake `Exec`: each run pops the next scripted outcome; a real op runs a real process. */
function fakeExec(runs: PyJson[], real: boolean, calls: unknown[]): Exec {
  return (request) => {
    const envDiff = Object.entries(request.env).filter(
      ([key, value]) => BASE_ENV[key as keyof typeof BASE_ENV] !== value,
    );
    const shown = [[request.file, ...request.args], request.timeoutMs ?? null];
    const input = request.input.length === 0 ? [] : [Buffer.from(request.input).toString()];
    calls.push([...shown, Object.fromEntries(envDiff), ...input]);
    const out = runs.shift();
    if (out === undefined) throw new Exhausted("pop from empty list");
    assert.ok(isDict(out), "unexpected gh run");
    if (out.has("timeout")) return { kind: "timeout" };
    const code = get(out, "oserror");
    if (real && typeof code === "string")
      return spawnExec({ ...request, file: code === "ENOENT" ? "/nonexistent/gh" : unrunnable });
    if (typeof code === "string") return { kind: "error", message: `spawnSync gh ${code}` };
    const [stdout, stderr, status] = [get(out, "out"), get(out, "err"), get(out, "exit")];
    if (real) {
      const args = ["-c", CHILD, str(stdout), str(stderr), String(Number(status)), ...request.args];
      return spawnExec({ ...request, file: "python3", args });
    }
    return {
      kind: "exit",
      status: Number(status),
      stdout: bytes(stdout),
      stderr: bytes(stderr),
    };
  };
}

/** One function the oracle runs: the spec of an op and the faked gh context. */
export type Fn = (spec: PyObject, ctx: GhContext) => unknown;
const FNS = new Map<string, Fn>([
  [
    "_gh",
    (s, ctx) =>
      gh(ctx, str(get(s, "host")), list(get(s, "args")).map(str), {
        timeout: seconds(get(s, "timeout")),
        deadline: instant(get(s, "deadline")),
      }),
  ],
  [
    "_graphql",
    (s, ctx) =>
      graphql(
        ctx,
        str(get(s, "host")),
        str(get(s, "query")),
        list(get(s, "vars")).map((pair) => [str(list(pair)[0]), list(pair)[1] ?? null] as const),
        {
          exposeErrors: get(s, "expose") === true,
          timeout: seconds(get(s, "timeout")),
          deadline: instant(get(s, "deadline")),
        },
      ),
  ],
  [
    "github_check_evidence",
    (s, ctx) => {
      const [itemId, repo] = list(get(s, "item")).map(str);
      return githubCheckEvidence(
        ctx,
        { itemId: itemId ?? "", repo: repo ?? "" },
        str(get(s, "head")),
        instant(get(s, "deadline")),
      );
    },
  ],
  [
    "_normalize_checks",
    (s) => normalizeChecks(pyJsonLoads(str(get(s, "runs_json"))), get(s, "require") === true),
  ],
  [
    "_status_snapshot",
    (s, ctx) => {
      const policy = get(s, "policy");
      return statusSnapshot(ctx, str(get(s, "host")), str(get(s, "slug")), str(get(s, "number")), {
        ...timing(s),
        cursor: get(s, "cursor") ?? null,
        includeChecks: get(s, "checks") === true,
        policyRef: typeof policy === "string" ? policy : null,
      });
    },
  ],
  [
    "github_closing_issues",
    (s, ctx) =>
      githubClosingIssues(
        ctx,
        str(get(s, "target")),
        get(s, "head") ?? null,
        get(s, "base") ?? null,
        timing(s),
      ),
  ],
  ["_check_contexts", (s) => checkContexts(loaded(s, "pull_json"))],
  ["policy_blob_oid_from_graphql", (s) => policyBlobOidFromGraphql(loaded(s, "repo_json"))],
  ["base_tip_oid_from_graphql", (s) => baseTipOidFromGraphql(loaded(s, "repo_json"))],
]);

function encode(value: unknown): unknown {
  if (value === null || value === undefined) return ["n"];
  if (typeof value === "boolean") return ["b", value];
  if (typeof value === "number") return ["i", String(value)];
  if (typeof value === "string") return ["s", value];
  if (value instanceof PyFloat) return ["f", String(value)];
  if (value instanceof PyInt) return ["i", String(value)];
  if (Array.isArray(value)) return ["l", value.map(encode)];
  const entries = value instanceof Map ? [...(value as PyObject).entries()] : Object.entries(value);
  return ["d", entries.map(([key, item]) => [key, encode(item)])];
}

/** The Python class name and attributes the oracle prints, for each exception the port raises. */
export function raised(error: unknown): unknown[] {
  if (error instanceof CalledProcessError)
    return [
      "CalledProcessError",
      error.message,
      encode([error.returncode, error.stdout, error.stderr]),
    ];
  if (error instanceof TimeoutExpired)
    return ["TimeoutExpired", error.message, encode(error.timeout)];
  if (error instanceof PyOSError) return ["OSError", error.message, encode(error.strerror)];
  if (error instanceof GraphQLRejection)
    return ["_GraphQLRejection", error.message, encode(error.single)];
  if (error instanceof UnknownRequiredChecks)
    return ["UnknownRequiredChecks", error.message, encode(error.command)];
  if (error instanceof Exhausted) return ["IndexError", error.message, ["n"]];
  if (error instanceof PendingRequiredChecks || error instanceof FailedRequiredChecks)
    return [error.constructor.name, error.message, encode([error.head, error.names])];
  const names: [new (...args: never[]) => Error, string][] = [
    [LandingRetry, "LandingRetry"],
    [QueueOutcomeUnknown, "QueueOutcomeUnknown"],
    [DupKeyError, "_DupKeyError"],
    [JsonDecodeError, "JSONDecodeError"],
    [PyUnicodeError, "UnicodeDecodeError"],
    [PyValueError, "ValueError"],
    [PyKeyError, "KeyError"],
    [PyTypeError, "TypeError"],
    [PyAttributeError, "AttributeError"],
  ];
  const name = names.find(([kind]) => error instanceof kind)?.[1];
  return name === undefined
    ? ["crash", String(error), ["n"]]
    : [name, (error as Error).message, ["n"]];
}

function local(op: readonly PyJson[], extra: ReadonlyMap<string, Fn>): unknown[] {
  const [fn, raw] = op;
  const spec = isDict(raw) ? raw : new Map<string, PyJson>();
  const ticks = list(get(spec, "clock")).map((tick) => instant(tick) ?? 0);
  let clockCalls = 0;
  const clock = {
    monotonic: () => {
      clockCalls++;
      return (ticks.length > 1 ? ticks.shift() : ticks[0]) ?? 0;
    },
  };
  const runs = [...list(get(spec, "runs"))];
  const calls: unknown[] = [];
  const ctx: GhContext = {
    exec: fakeExec(runs, get(spec, "real") === true, calls),
    clock,
    probe: () => "runs",
    plain: () => true,
    cwd: root,
    env: BASE_ENV,
  };
  let result: unknown[];
  try {
    const call = FNS.get(str(fn)) ?? extra.get(str(fn));
    assert.ok(call);
    result = ["ok", encode(call(spec, ctx))];
  } catch (error) {
    if (error instanceof Defer) return ["defer", error.message];
    result = ["raise", ...raised(error)];
  }
  return [...result, calls, clockCalls, runs.length];
}

// Texts that are the port's to match; other TypeError and AttributeError texts name Python's types
// or change between versions, and the decode texts are not shown (every caller prints a fixed text
// for them, cases.md D4).
const DELIBERATE = ["expected a GitHub JSON object", "expected a GitHub check list"];
const TEXT_FREE = [
  "CalledProcessError",
  "TimeoutExpired",
  "OSError",
  "UnicodeDecodeError",
  "JSONDecodeError",
  "AttributeError",
];
function comparable(outcome: unknown[]): string {
  const shown = [...outcome];
  if (shown[0] === "raise") {
    const [cls, message] = [shown[1], shown[2]];
    const free =
      TEXT_FREE.includes(String(cls)) ||
      (cls === "TypeError" && !DELIBERATE.includes(String(message)));
    if (free) shown[2] = null;
  }
  return JSON.stringify(shown);
}

/** `json.dumps` of an op: a PyFloat keeps its float spelling, so both sides read the same value. */
export function dumps(value: unknown): string {
  if (value instanceof PyFloat && !Number.isFinite(value.value))
    return Number.isNaN(value.value) ? "NaN" : value.value > 0 ? "Infinity" : "-Infinity";
  if (value instanceof PyFloat) return String(value);
  if (Array.isArray(value)) return `[${value.map(dumps).join(",")}]`;
  if (value instanceof Map) return dumps(Object.fromEntries(value as PyObject));
  if (value !== null && typeof value === "object")
    return `{${Object.entries(value)
      .map(([key, item]) => `${JSON.stringify(key)}:${dumps(item)}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

/** A small seeded generator; fast-check supplies the seeds. */
export interface Gen {
  next: () => number;
  pick: <T>(items: readonly T[]) => T;
  maybe: <T>(odds: number, value: () => T) => T | undefined;
}
export function generator(seed: number): Gen {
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

export const b64 = (text: string | Uint8Array): string => Buffer.from(text).toString("base64");
const head40 = (char: string) => char.repeat(40);

/** The ops one gh call replays: `_gh`, and `_graphql` (both error modes) or the check evidence. */
export function replay(call: PyObject, real: boolean): unknown[] {
  const argv = list(get(call, "argv")).map(str);
  const outcome = get(call, "outcome");
  assert.ok(isDict(outcome));
  const run =
    get(outcome, "exit") === undefined
      ? Object.fromEntries(outcome)
      : {
          exit: get(outcome, "exit"),
          out: b64(str(get(outcome, "stdout"))),
          err: b64(str(get(outcome, "stderr"))),
        };
  const base = { runs: [run], timeout: get(call, "timeout") ?? null, ...(real ? { real } : {}) };
  if (argv[1] === "pr") {
    let fresh = head40("a");
    try {
      const data = pyJsonLoads(str(get(outcome, "stdout")));
      const head = isDict(data) ? get(data, "headRefOid") : undefined;
      if (typeof head === "string") fresh = head;
    } catch {
      // an unreadable rollup keeps the placeholder head
    }
    const item = [argv[3], argv[5]];
    return [fresh, head40("f")].map((head) => ["github_check_evidence", { ...base, item, head }]);
  }
  const hosted = argv[2] === "--hostname";
  const host = hosted ? argv[3] : "github.com";
  const args = argv.slice(hosted ? 4 : 2);
  const ops: unknown[] = [["_gh", { ...base, host, args }]];
  if (args[0] !== "graphql") return ops;
  const vars: unknown[] = [];
  for (let at = 3; at + 1 < args.length; at += 2) {
    const [flag, pair = ""] = [args[at], args[at + 1]];
    const [key, value] = [pair.slice(0, pair.indexOf("=")), pair.slice(pair.indexOf("=") + 1)];
    vars.push([key, flag === "-F" && String(Number(value)) === value ? Number(value) : value]);
  }
  const query = (args[2] ?? "").slice("query=".length);
  for (const expose of [true, false])
    ops.push(["_graphql", { ...base, host, query, vars, expose }]);
  return ops;
}

const fixture = (name: string): readonly PyJson[] =>
  list(
    get(
      pyJsonLoads(readFileSync(new URL(`fixtures/${name}`, import.meta.url), "utf8")) as PyObject,
      "calls",
    ),
  );
// The live calls carry rc, stdout and stderr at the top level.
export const live = fixture("gh-recorded.json")
  .filter(isDict)
  .map((call) => {
    const outcome = new Map([
      ["exit", get(call, "rc") ?? null],
      ["stdout", get(call, "stdout") ?? null],
      ["stderr", get(call, "stderr") ?? null],
    ]);
    return new Map<string, PyJson>([
      ["argv", get(call, "argv") ?? null],
      ["outcome", outcome],
    ]);
  });
export const teed = fixture("gh-test-calls.json").filter(isDict);

/** More functions for both sides: Python source that adds to `FNS`, and the TS ones. */
export interface Extra {
  python: string;
  fns: ReadonlyMap<string, Fn>;
}

/** Runs every op on both sides; returns each TS outcome label with its count and the defers. */
export function differential(
  recorded: readonly unknown[],
  generated: readonly unknown[],
  extra: Extra = { python: "", fns: new Map() },
): { deferred: number; reached: (prefix: string, minimum: number) => void } {
  const opsText = dumps([...recorded, ...generated]);
  const ops = pyJsonLoads(opsText) as readonly (readonly PyJson[])[];
  const expected = python(opsText, extra.python);
  assert.equal(expected.length, ops.length);
  let deferred = 0;
  const outcomes = new Map<string, number>();
  for (const [index, op] of ops.entries()) {
    const shown = local(op, extra.fns);
    if (shown[0] === "defer") {
      deferred++;
      assert.ok(
        index >= recorded.length,
        `recorded op deferred: ${JSON.stringify(shown)} ${dumps(op)}`,
      );
      // The forge reads keep Python's ints past 2**53 (B6m).
      assert.notEqual(shown[1], "JSON integer beyond 2**53", dumps(op));
      continue;
    }
    assert.equal(comparable(shown), comparable(expected[index] as unknown[]), dumps(op));
    const label = `${str(op[0])} ${JSON.stringify(shown).slice(0, 70)}`;
    outcomes.set(label, (outcomes.get(label) ?? 0) + 1);
  }
  const reached = (prefix: string, minimum: number) => {
    let count = 0;
    for (const [label, seen] of outcomes) if (label.startsWith(prefix)) count += seen;
    assert.ok(count >= minimum, `${prefix}: ${count}`);
  };
  return { deferred, reached };
}
