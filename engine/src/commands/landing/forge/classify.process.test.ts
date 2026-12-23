// Differential test of the queue rejection classifier, the forge texts and the required-check holds
// against the Python oracle (cases.md F1, Q5-Q9, Q24). The corpus is every call orch_landing's
// tests make to these functions, recorded, plus generated gh failures, messages and forge ranges.
// Both sides decode the same op text with json.loads semantics, so ints, floats and dict order agree.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { Defer } from "../../review/report-text.ts";
import {
  adapterQueueRejected,
  adapterRequiredChecks,
  CalledProcessError,
  checkAdapterPending,
  commandError,
  DupKeyError,
  FailedRequiredChecks,
  forgeMessage,
  get,
  graphqlPendingError,
  GraphQLRejection,
  hasNon422HttpCode,
  hasPartialGraphqlData,
  isDict,
  isList,
  isPendingChecksRejection,
  isPendingText,
  JsonDecodeError,
  LandingRetry,
  manualCheckRoute,
  parseJsonNoPartial,
  PendingRequiredChecks,
  PyFloat,
  PyInt,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyUnicodeError,
  PyValueError,
  QueueOutcomeUnknown,
  singleLine,
  TimeoutExpired,
  UnknownRequiredChecks,
} from "./entry.ts";
import type { PyJson, PyObject, Redact } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const reference = String.raw`
import json, subprocess, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
landing = orch._sibling_module("orch_landing")

PLAIN = {"ValueError": ValueError, "LandingRetry": landing.LandingRetry,
         "QueueOutcomeUnknown": landing.QueueOutcomeUnknown, "_DupKeyError": landing._DupKeyError,
         "UnicodeError": UnicodeError, "TypeError": TypeError, "KeyError": KeyError}

def exc_of(s):
    kind, cls, msg = s["kind"], s.get("cls"), s.get("message")
    if kind == "called":
        return subprocess.CalledProcessError(s["rc"], ["gh"], output=s["stdout"], stderr=s["stderr"])
    if kind == "timeout":
        t = s["timeout"]
        return subprocess.TimeoutExpired(["gh"], t["int"] if "int" in t else float(t["float"]))
    if kind == "oserror":
        return OSError() if s["strerror"] is None else OSError(2, s["strerror"])
    if cls == "PendingRequiredChecks":
        return landing.PendingRequiredChecks(s["head"], s["names"])
    if cls == "FailedRequiredChecks":
        return landing.FailedRequiredChecks(s["head"], s["names"])
    if cls == "_GraphQLRejection":
        return landing._GraphQLRejection(msg, single=s.get("single", True))
    if cls == "UnknownRequiredChecks":
        return landing.UnknownRequiredChecks(msg, s.get("command"))
    if cls == "JSONDecodeError":
        exc = json.JSONDecodeError("x", "", 0)
        exc.args = (msg,)
        return exc
    return PLAIN[cls](msg)

def redactor(flag):
    return (lambda text: text.replace("hunter2", "<redacted>")) if flag else None

CALLS = {
    "_single_line": landing._single_line,
    "_parse_json_no_partial": landing._parse_json_no_partial,
    "_has_partial_graphql_data": lambda streams: landing._has_partial_graphql_data(*streams),
    "_has_non_422_http_code": lambda streams: landing._has_non_422_http_code(*streams),
    "_is_pending_text": landing._is_pending_text,
    "_graphql_pending_error": landing._graphql_pending_error,
    "is_pending_checks_rejection":
        lambda exc, known: landing.is_pending_checks_rejection(exc_of(exc), known_pending=known),
    "_forge_message": lambda message, flag: landing._forge_message(message, redact=redactor(flag)),
    "_command_error":
        lambda exc, program, flag: landing._command_error(exc_of(exc), program, redact=redactor(flag)),
    "adapter_queue_rejected": lambda exc: landing.adapter_queue_rejected(exc_of(exc)),
    "adapter_required_checks": landing.adapter_required_checks,
    "check_adapter_pending": lambda current, regime: landing.check_adapter_pending(current, regime=regime),
    "_manual_check_route": landing._manual_check_route,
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

def run(op):
    try:
        return ["ok", enc(CALLS[op[0]](*op[1:]))]
    except Exception as exc:
        return ["raise", type(exc).__name__, str(exc)]

print(json.dumps([run(op) for op in json.loads(sys.stdin.read())]))
`;

function python(text: string): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: text,
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

const text = (value: PyJson | undefined): string | null =>
  typeof value === "string" ? value : null;
const list = (value: PyJson | undefined): readonly PyJson[] => (isList(value) ? value : []);
const names = (value: PyJson | undefined): string[] => list(value).map(String);

function str(value: PyJson | undefined): string {
  assert.equal(typeof value, "string", JSON.stringify(value));
  return value as string;
}

function dict(value: PyJson | undefined): PyObject {
  assert.ok(isDict(value));
  return value;
}

function timeout(spec: PyObject): number | PyFloat {
  const value = get(spec, "int");
  return typeof value === "number" ? value : new PyFloat(Number(get(spec, "float")));
}

/** The exception a recorded or generated spec describes, as the oracle builds it. */
function excOf(value: PyJson | undefined): Error {
  const spec = dict(value);
  const field = (key: string) => get(spec, key);
  if (field("kind") === "called")
    return new CalledProcessError(
      Number(field("rc")),
      text(field("stdout")),
      text(field("stderr")),
    );
  if (field("kind") === "timeout") return new TimeoutExpired(timeout(dict(field("timeout"))));
  if (field("kind") === "oserror") return new PyOSError(text(field("strerror")));
  const said = str(field("message"));
  const head = () => str(field("head"));
  const built = new Map<string, () => Error>([
    ["PendingRequiredChecks", () => new PendingRequiredChecks(head(), names(field("names")))],
    ["FailedRequiredChecks", () => new FailedRequiredChecks(head(), names(field("names")))],
    ["_GraphQLRejection", () => new GraphQLRejection(said, field("single") !== false)],
    ["UnknownRequiredChecks", () => new UnknownRequiredChecks(said, text(field("command")))],
    ["JSONDecodeError", () => new JsonDecodeError(said)],
    ["ValueError", () => new PyValueError(said)],
    ["LandingRetry", () => new LandingRetry(said)],
    ["QueueOutcomeUnknown", () => new QueueOutcomeUnknown(said)],
    ["_DupKeyError", () => Object.assign(new DupKeyError(), { message: said })],
    ["UnicodeError", () => new PyUnicodeError(said)],
    ["TypeError", () => new PyTypeError(said)],
    ["KeyError", () => new PyKeyError(said)],
  ]).get(str(field("cls")));
  assert.ok(built, JSON.stringify(field("cls")));
  return built();
}

const redact: Redact = (shown) => shown.replaceAll("hunter2", "<redacted>");
const redacts = (flag: PyJson | undefined) => (flag === true ? redact : undefined);

const CALLS = new Map<string, (args: readonly PyJson[]) => unknown>([
  ["_single_line", ([raw]) => singleLine(raw)],
  ["_parse_json_no_partial", ([raw]) => parseJsonNoPartial(raw)],
  ["_has_partial_graphql_data", ([streams]) => hasPartialGraphqlData(...list(streams))],
  ["_has_non_422_http_code", ([streams]) => hasNon422HttpCode(...list(streams))],
  ["_is_pending_text", ([raw, known]) => isPendingText(raw, list(known))],
  ["_graphql_pending_error", ([raw, known]) => graphqlPendingError(raw, list(known))],
  [
    "is_pending_checks_rejection",
    ([exc, known]) => isPendingChecksRejection(excOf(exc), list(known)),
  ],
  ["_forge_message", ([raw, flag]) => forgeMessage(text(raw), redacts(flag))],
  [
    "_command_error",
    ([exc, program, flag]) => commandError(excOf(exc), str(program), redacts(flag)),
  ],
  ["adapter_queue_rejected", ([exc]) => adapterQueueRejected(excOf(exc))],
  ["adapter_required_checks", ([current]) => adapterRequiredChecks(dict(current))],
  ["check_adapter_pending", ([current, regime]) => checkAdapterPending(dict(current), str(regime))],
  [
    "_manual_check_route",
    ([host, slug, number, head]) => manualCheckRoute(str(host), str(slug), str(number), str(head)),
  ],
]);

function encode(value: unknown): unknown {
  if (value === null) return ["n"];
  if (typeof value === "boolean") return ["b", value];
  if (typeof value === "number") return ["i", String(value)];
  if (typeof value === "string") return ["s", value];
  if (value instanceof PyFloat) return ["f", String(value)];
  if (value instanceof PyInt) return ["i", String(value)];
  if (Array.isArray(value)) return ["l", value.map(encode)];
  if (value instanceof Map)
    return ["d", [...(value as PyObject).entries()].map(([key, item]) => [key, encode(item)])];
  return ["?", typeof value];
}

/** What the oracle prints for an exception: its Python class name and `str(exc)`. */
function raised(error: unknown): unknown {
  if (error instanceof Defer) return ["defer", error.message];
  if (error instanceof PendingRequiredChecks)
    return ["raise", "PendingRequiredChecks", error.message];
  if (error instanceof FailedRequiredChecks)
    return ["raise", "FailedRequiredChecks", error.message];
  if (error instanceof PyKeyError) return ["raise", "KeyError", error.message];
  return ["crash", String(error)];
}

function local(op: readonly PyJson[]): unknown {
  const call = CALLS.get(str(op[0]));
  assert.ok(call, JSON.stringify(op[0]));
  try {
    return ["ok", encode(call(op.slice(1)))];
  } catch (error) {
    return raised(error);
  }
}

/** A defer is allowed only where Python's Unicode tables or `str()` would decide (cases.md X1). */
function deferAllowed(op: readonly PyJson[], shown: string): boolean {
  for (const char of shown) if (char.charCodeAt(0) > 0x7f) return true;
  const head = op[0] === "check_adapter_pending" && isDict(op[1]) ? get(op[1], "head") : "";
  return head !== undefined && typeof head !== "string";
}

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
  return { next, pick };
}
type Gen = ReturnType<typeof generator>;

const PREFIXES = ["", "", "", "gh: ", "gh:  ", "HTTP 422: ", "HTTP/2 422 Unprocessable Entity - "];
const PREFIXES_MORE = [
  "HTTP 404: ",
  "gh: HTTP 403 Forbidden: ",
  "HTTP/2 502 Bad Gateway - ",
  "HTTP 408 - ",
  "http/1.1 422 ",
  "GraphQL: ",
  "GraphQL error: ",
  "gh: GraphQL: ",
  "graphql-",
];
// Pending texts gh and GitHub print, near misses each regex alternative must refuse, and texts
// that name a known check.
const STATEMENTS = [
  'Pull request Required status check "CI" is expected',
  'Required status check "build-and-deploy" is expected.',
  'Required status check "is" is expected',
  'required check "no-op" is expected',
  "required status checks are pending",
  "Required checks are still in progress",
  "required checks remain queued",
  "required check is currently waiting for status",
  "required checks: pending",
  "required status checks \u2014 in progress",
  "required checks are pending \u2014 waiting for status",
  "required checks have not yet completed",
  "required check not satisfied",
  "required check CI is pending",
  "required check ok is pending",
  "pull request required status check lint is still queued",
  "waiting for required status checks to pass",
  "waiting for all checks",
  "status checks are still queued",
  "status check expected",
  "status checks waiting",
  "CI is pending",
  "checks CI is still pending",
  "release: queued",
  "required status build-and-deploy \u2014 in progress",
  "No CI is pending",
  "CI isn't pending",
  "CI is not pending",
  "Pull request is not mergeable",
  "merge conflict",
  'Required status check "CI" failed',
  "required checks are failing",
  "API rate limit exceeded",
  "Resource not accessible by integration",
  "review required",
  "checks are optional",
  "the pull request is in draft",
  "something went wrong",
];
const SUFFIXES = ["", "", "", ".", " (HTTP 422)", " (enqueuePullRequest)", " (http/2 422)", ".."];
const EXTRA = [
  ["", "", "", "", "", "", " HTTP 404", " HTTP 408", " HTTP 500", " HTTP/2.0 403", " HTTP 4220"],
  [" (HTTP 422)", "\n", "\r\n", "\nsecond line", "\x1b[31m", "\x00", "\x7f", " hunter2", "'"],
  ["\u2019", "\u02bc", "`", "\u2028", "\x85", "\xa0", "\ufeff", "\u2014", "\u00e9", "\u0130"],
  ["\u017f", "\u{1f600}"],
].flat();
const KNOWN: readonly (readonly PyJson[])[] = [
  [[], [], ["CI"], ["CI", "build-and-deploy"], [" release "], ["a.b(c)+"], ["No CI"]],
  [["isn't"], [1, "CI"], [""], ["build\tx"], ["ci-not-ready"], ["CI / no-op"]],
].flat();

function recase(gen: Gen, shown: string): string {
  const roll = gen.next();
  if (roll < 0.3) return shown.toUpperCase();
  if (roll < 0.6) return shown.toLowerCase();
  return shown;
}

/** A gh or adapter message: prefixes, a statement, suffixes, case, spacing and stray characters. */
function message(gen: Gen): string {
  const prefix = gen.next() < 0.7 ? gen.pick(PREFIXES) : gen.pick(PREFIXES_MORE);
  let shown = recase(gen, prefix + gen.pick(STATEMENTS) + gen.pick(SUFFIXES));
  if (gen.next() < 0.25) shown = shown.replaceAll(" ", gen.pick(["  ", "\t", " \t "]));
  if (gen.next() < 0.2)
    shown = shown.replaceAll("'", gen.pick(["`", "\u2018", "\u2019", "\u02bc"]));
  const at = Math.floor(gen.next() * (shown.length + 1));
  if (gen.next() < 0.4) shown = shown.slice(0, at) + gen.pick(EXTRA) + shown.slice(at);
  return shown + gen.pick(["", "", "", "\n", "\r\n", " ", "\t"]);
}

/** A JSON body as gh prints it: GraphQL errors, partial data, repeats, REST bodies, junk. */
function body(gen: Gen, shown: string): string {
  const error = () =>
    JSON.stringify({ message: gen.next() < 0.1 ? gen.pick(["", "  ", null, 1]) : shown });
  const bodies = [
    `{"errors":[${error()}]}`,
    `{"data":{"enqueuePullRequest":null},"errors":[${error()}]}`,
    `{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":"MQE_1"}}},"errors":[${error()}]}`,
    `{"data":null,"errors":[${error()},${error()}]}`,
    `{"errors":[],"errors":[${error()}]}`,
    `{"message":${JSON.stringify(shown)},"documentation_url":"https://docs.github.com/rest","status":"422"}`,
    `{"errors":${error()}}`,
    `{"data":{"repository":{"pullRequest":null}},"errors":[${error()}]}`,
    // Ints past 2**53, which Python reads exactly.
    `{"data":{"enqueuePullRequest":{"mergeQueueEntry":{"id":12345678901234567890}}},"errors":[${error()}]}`,
    `{"data":null,"errors":[${error()}],"n":-9007199254740993}`,
    gen.pick(["[]", "null", JSON.stringify(shown), "{", '{"data":{"x":1}}']),
  ];
  return gen.pick(["", "", "", "\ufeff", " ", "\n"]) + gen.pick(bodies) + gen.pick(["", "\n"]);
}

function stream(gen: Gen): string | null {
  const roll = gen.next();
  if (roll < 0.15) return gen.pick(["", "\n", null]);
  return roll < 0.55 ? message(gen) : body(gen, message(gen));
}

const VALUE_CLASSES = [
  ["ValueError", "LandingRetry", "QueueOutcomeUnknown", "_GraphQLRejection", "_DupKeyError"],
  ["UnknownRequiredChecks", "PendingRequiredChecks", "FailedRequiredChecks", "JSONDecodeError"],
  ["UnicodeError"],
].flat();

/** An exception spec in the recorded format: what a failed gh or adapter call raised. */
function excSpec(gen: Gen): unknown {
  const roll = gen.next();
  if (roll < 0.6)
    return { kind: "called", rc: gen.pick([1, 2, 4]), stdout: stream(gen), stderr: stream(gen) };
  if (roll < 0.88)
    return {
      kind: "value",
      cls: gen.pick(VALUE_CLASSES),
      message: gen.next() < 0.7 ? message(gen) : body(gen, message(gen)),
      head: "95451410be7e",
      names: gen.pick([["CI"], ["CI", "build"], []]),
      single: gen.next() < 0.5,
      command: gen.pick([null, "gh pr checks 7"]),
    };
  if (roll < 0.93)
    return {
      kind: "oserror",
      strerror: gen.pick(["No such file or directory", null, "", "denied\x1b[0m hunter2"]),
    };
  if (roll < 0.97)
    return {
      kind: "timeout",
      timeout: gen.pick([{ int: 15 }, { float: "14.5" }, { float: "0.30000000000000004" }]),
    };
  return { kind: "other", cls: gen.pick(["TypeError", "KeyError"]), message: message(gen) };
}

const CHECK_NAMES = [
  ["CI", "CI", "build", "build", "lint", "deploy", " CI ", "", "  ", "a\tb"],
  ["x\x00", "line\u2028", "deploy\u2019s", 5, null],
].flat();
const STATUSES = [
  ["pending", "pending", "PENDING", "failed", "failed", "FAILURE", "error", "cancelled"],
  ["TIMED_OUT", "success", "expected", "", null, 3, "pend\u0130ng"],
].flat();

/** A forge range with required, optional and malformed checks, and a head that may be missing. */
function currentSpec(gen: Gen): unknown {
  const checks = Array.from({ length: 1 + Math.floor(gen.next() * 6) }, () => {
    if (gen.next() < 0.1) return gen.pick(["x", 1, null, []]);
    const check: Record<string, unknown> = {};
    if (gen.next() < 0.9) check.name = gen.pick(CHECK_NAMES);
    if (gen.next() < 0.9) check.status = gen.pick(STATUSES);
    if (gen.next() < 0.9)
      check.required = gen.pick([true, true, true, true, true, false, "true", null, 1]);
    return check;
  });
  const current: Record<string, unknown> = { target: "forge.example/team/example#7" };
  const head = gen.pick(["95451410be7e", "95451410be7e", "95451410be7e", 5, null, undefined]);
  if (head !== undefined) current.head = head;
  current.checks = gen.next() < 0.1 ? gen.pick(["x", null, {}]) : checks;
  return current;
}

/** One seed's ops: an exception through each classifier, a text through each helper, a range. */
function generatedOps(seed: number): unknown[] {
  const gen = generator(seed);
  const exc = excSpec(gen);
  const known = gen.pick(KNOWN);
  const shown = gen.next() < 0.9 ? stream(gen) : gen.pick([5, null]);
  const other = stream(gen);
  const current = currentSpec(gen);
  const route = [gen.pick(["github.com", "ghe.example:8443"]), gen.pick(["org/repo", "o r/it's"])];
  return [
    ["adapter_queue_rejected", exc],
    ["is_pending_checks_rejection", exc, known],
    ["_command_error", exc, gen.pick(["gh", "gh", "adapter"]), gen.next() < 0.5],
    ["_is_pending_text", shown, known],
    ["_single_line", shown],
    ["_forge_message", typeof shown === "string" ? shown : null, gen.next() < 0.5],
    ["_has_non_422_http_code", [shown, other]],
    ["_parse_json_no_partial", shown],
    ["_has_partial_graphql_data", [shown, other]],
    ["_graphql_pending_error", shown, known],
    ["adapter_required_checks", current],
    ["check_adapter_pending", current, gen.pick(["auto", "in-queue", "before-enqueue", "queue"])],
    ...(gen.next() < 0.05
      ? [["_manual_check_route", ...route, gen.pick(["7", "1 2"]), "abc"]]
      : []),
  ];
}

const recorded = (
  JSON.parse(readFileSync(new URL("fixtures/landing-calls.json", import.meta.url), "utf8")) as {
    ops: unknown[];
  }
).ops;

void test("the classifier, forge texts and required-check holds match the Python oracle", () => {
  const generated = fc.sample(fc.integer(), { numRuns: 1500, seed: 617_71 }).flatMap(generatedOps);
  const raw = [...recorded, ...generated];
  const opsText = JSON.stringify(raw);
  const ops = pyJsonLoads(opsText) as readonly (readonly PyJson[])[];
  const expected = python(opsText);
  assert.equal(expected.length, ops.length);
  let deferred = 0;
  const outcomes = new Map<string, number>();
  for (const [index, op] of ops.entries()) {
    const input = JSON.stringify(raw[index]);
    const shown = JSON.stringify(local(op));
    if (shown.startsWith('["defer"')) {
      deferred++;
      assert.ok(index >= recorded.length && deferAllowed(op, input), `${shown} ${input}`);
      continue;
    }
    assert.equal(shown, JSON.stringify(expected[index]), input);
    const outcome = `${str(op[0])} ${shown.slice(0, 60)}`;
    outcomes.set(outcome, (outcomes.get(outcome) ?? 0) + 1);
  }
  assert.ok(generated.length >= 3000, `${generated.length} generated ops`);
  assert.ok(deferred < ops.length * 0.05, `${deferred} of ${ops.length} deferred`);
  // The generated corpus reaches each decision the oracle can make, both ways.
  const reached = (prefix: string, minimum: number) => {
    let count = 0;
    for (const [outcome, seen] of outcomes) if (outcome.startsWith(prefix)) count += seen;
    assert.ok(count >= minimum, `${prefix}: ${count}`);
  };
  reached('adapter_queue_rejected ["ok",["b",true]]', 100);
  reached('adapter_queue_rejected ["ok",["b",false]]', 100);
  reached('is_pending_checks_rejection ["ok",["b",true]]', 50);
  reached('is_pending_checks_rejection ["ok",["b",false]]', 100);
  reached('_is_pending_text ["ok",["b",true]]', 50);
  reached('_graphql_pending_error ["ok",["b",true]]', 10);
  reached('_graphql_pending_error ["ok",["n"]]', 10);
  reached('_parse_json_no_partial ["ok",["d"', 50);
  reached('_has_partial_graphql_data ["ok",["b",true]]', 50);
  reached('_has_non_422_http_code ["ok",["b",true]]', 50);
  reached('_single_line ["ok",["n"]]', 50);
  reached('check_adapter_pending ["raise","PendingRequiredChecks"', 20);
  reached('check_adapter_pending ["raise","FailedRequiredChecks"', 20);
  reached('check_adapter_pending ["raise","KeyError"', 5);
  reached('check_adapter_pending ["ok",["l",[["s"', 20);
  for (const shown of ["gh timed out after", "cannot run gh", "gh exited", "invalid gh response"])
    reached(`_command_error ["ok",["s","${shown}`, 5);
});
