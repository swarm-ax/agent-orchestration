// The F9 oracle and its seeded operations: one python3 runs Python's real `_read_landing_range` for
// each operation, with the real CLI parser, `_landing_retry`, `landing_ref_key` and
// `_check_ref_against_target`, and scripted fakes for what #617 ports elsewhere: the forge read, the
// checkout's forge remotes, the one-call GitHub state and executable admission, and GitHub's closing
// issues. Every fake call is recorded, so the TypeScript side, given the same script, must make the
// same calls.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

import {
  LandingRetry,
  PyAttributeError,
  pyJsonLoads,
  PyKeyError,
  PyOSError,
  PyTypeError,
  PyValueError,
  QueueOutcomeUnknown,
  RecoverableError,
} from "./entry.ts";
import type { PyJson, PyObject, RangeReadPorts } from "./entry.ts";
import { generator } from "./gh-harness.process.test.ts";
import type { Gen } from "./gh-harness.process.test.ts";

/** One scripted reply: a value, or an exception by class name and text, after which the fake set
 * `a._landing_recovery` when `recovery` is given. */
export type Step = {
  readonly return?: unknown;
  readonly raise?: readonly [string, string];
  readonly recovery?: string;
};
export type Fake = "read" | "has" | "state" | "admission" | "closing";
export type RangeOp = {
  readonly argv: readonly string[];
  readonly script: Readonly<Partial<Record<Fake, readonly Step[]>>>;
};

const root = resolve(fileURLToPath(import.meta.url), "../../../../../..");

/** The fakes of the oracle, for another oracle that has `orch` and `core`: `STATE["script"]` holds
 * the steps by fake, `STATE["calls"]` the calls and `STATE["ns"]` the namespace. */
export const RANGE_FAKES = String.raw`
parser = orch._sibling_module("orch_cli").build_parser(core)
pre = orch._sibling_module("orch_landing_preflight")
once = orch._sibling_module("orch_landing_once")
landing = orch._sibling_module("orch_landing")
RAISE = {"ValueError": ValueError, "OSError": OSError, "LandingRetry": landing.LandingRetry,
         "QueueOutcomeUnknown": landing.QueueOutcomeUnknown}
KINDS = (landing.QueueOutcomeUnknown, landing.LandingRetry, OSError, KeyError, TypeError,
         AttributeError, ValueError)
STATE = {"calls": [], "script": {}}

def kind(exc):
    return next((cls.__name__ for cls in KINDS if isinstance(exc, cls)), type(exc).__name__)

def answer(name, a, default):
    steps = STATE["script"].get(name)
    entry = steps.pop(0) if steps else {}
    if "recovery" in entry:
        a._landing_recovery = entry["recovery"]
    if "raise" in entry:
        cls, message = entry["raise"]
        raise RAISE[cls](message)
    return entry.get("return", default)

def read(core_, a, operation, current=None, **kw):
    STATE["calls"].append(["read", operation, a.adapter, a.target])
    return answer("read", a, None)

def has(root_, repo):
    STATE["calls"].append(["has", root_, repo])
    return answer("has", STATE["ns"], True)

def state(core_, a, *, reviewed=None, timeout=None, deadline=None):
    STATE["calls"].append(["state", a.target])
    return tuple(answer("state", a, ["a" * 40, "main", []]))

def admission(core_, a, current, *, reviewed=None, timeout=None, deadline=None):
    STATE["calls"].append(["admission", current.get("head"), current.get("linked_issues")])
    return answer("admission", a, None)

def closing(ref, *, expected_head=None, expected_base_ref=None, deadline=None):
    STATE["calls"].append(["closing", ref, expected_head, expected_base_ref])
    return answer("closing", STATE["ns"], [])

pre._landing_forge_call = read
core._checkout_has_forge_repo = has
once._github_landing_state = state
once._adapter_admission = admission
landing.github_closing_issues = closing
`;

const oracle = String.raw`
import contextlib, io, json, os, sys
sys.path.insert(0, os.path.abspath("skills/agent-orchestration/scripts"))
import orch
core = orch._review_outcome.args[0]
req = json.load(sys.stdin)
${RANGE_FAKES}
def after(ns):
    names = vars(ns)
    issues = names.get("_linked_issues", "unset")
    issues = list(issues) if isinstance(issues, (list, tuple)) else issues
    return [issues, names.get("_landing_recovery", "unset")]

def run(op):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            ns = parser.parse_args(op["argv"])
    except (SystemExit, Exception):
        return ["argv-error"]
    plain = {k: v for k, v in vars(ns).items() if v is None or isinstance(v, (str, bool, int, list))}
    one_call = pre._one_call(ns)
    STATE.update(calls=[], ns=ns, script={k: list(v) for k, v in op["script"].items()})
    try:
        item, current = pre._read_landing_range(core, ns, "co", one_call)
        result = ["ok", item.ref, json.dumps(current)]
    except Exception as exc:
        result = ["raise", kind(exc), str(exc)]
    return [plain, one_call, result, after(ns), STATE["calls"]]

print(json.dumps([run(op) for op in req["ops"]]))
`;

/** Python's `[namespace, one_call, outcome, [linked issues, recovery], calls]` per op, as JSON. */
export function python(ops: readonly RangeOp[]): string {
  const run = spawnSync("python3", ["-I", "-c", oracle], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify({ ops }),
    maxBuffer: 1 << 28,
  });
  assert.equal(run.status, 0, run.stderr);
  return run.stdout;
}

export const SHA = { a: "a".repeat(40), b: "b".repeat(40), c: "c".repeat(40) };
const ISSUES = [[], [], ["github.com/o/r#5"], ["github.com/o/r#5", "gitlab.com/g/p#9"]];

/** The live range the forge reads for `target`, now and then of another item, repo or head. */
function range(gen: Gen, target: string): Step {
  const item = gen.next() < 0.9 ? target : gen.pick(["github.com/o/r#13", "PR-12"]);
  const repo = item.includes("#") ? item.slice(0, item.indexOf("#")) : "github.com/o/r";
  const fields: Record<string, unknown> = {
    repo: gen.next() < 0.93 ? repo : "github.com/o/other",
    target: item,
    base: SHA.c,
    base_ref: gen.next() < 0.85 ? "main" : "release/1.0",
    head: gen.next() < 0.85 ? SHA.a : SHA.b,
  };
  // A read without the head, the base ref or both: Python's tuple names the first one it misses.
  const drop =
    gen.maybe(0.05, () => gen.pick([["head"], ["base_ref"], ["head", "base_ref"]])) ?? [];
  const value = Object.fromEntries(Object.entries(fields).filter(([key]) => !drop.includes(key)));
  const issues = gen.maybe(0.6, () => gen.pick(ISSUES));
  if (issues !== undefined) value["linked_issues"] = issues;
  return { return: value };
}

const ERRORS: readonly Step[] = [
  { raise: ["ValueError", "the forge read failed"] },
  { raise: ["LandingRetry", "GitHub is busy"] },
  { raise: ["LandingRetry", "PR head changed before the read"] },
  { raise: ["QueueOutcomeUnknown", "the queue may have changed"] },
  { raise: ["OSError", "io"] },
  { raise: ["ValueError", "linked issues are not canonical"], recovery: '"${EDITOR:-vi}" adapter' },
];

function state(gen: Gen): Step {
  if (gen.next() < 0.08)
    return gen.pick<Step>([
      { raise: ["ValueError", "the pull request is closed; reopen it before landing"] },
      {
        raise: ["LandingRetry", "queue removed it"],
        recovery: "orch.py land-check --retry-removed X",
      },
    ]);
  const head = gen.next() < 0.9 ? SHA.a : SHA.b;
  return { return: [head, gen.next() < 0.92 ? "main" : "release/1.0", gen.pick(ISSUES)] };
}

const REFS = (target: string): string[] => [
  target,
  target,
  "PR-12",
  "PR-3",
  "PR-13",
  " PR-12 ",
  "github.com/o/r#5",
  "gitlab.com/g/p#9",
  "github.com/O/R#12",
  "github.com/o/r#13",
  "https://github.com/o/r/pull/12",
  "https://github.com/o/r/pull/12/files",
  "https://github.com/o/r/issues/5",
  "https://gitlab.com/g/p/-/merge_requests/3",
];

/** One range read: one call or a receipt read, by the GitHub, an executable or a state adapter. */
export function rangeOp(gen: Gen): RangeOp {
  const target = gen.pick([
    "github.com/o/r#12",
    "github.com/o/r#12",
    "github.com/O/R#12",
    "gitlab.com/g/p#3",
    "PR-12",
    "github.com/o/r#x",
  ]);
  const receipt = gen.next() < 0.5;
  const source = gen.pick(["github", "github", "github", "/opt/adapter", "/opt/adapter", "state"]);
  const ref = gen.next() < 0.01 ? "caf\u00e9" : gen.pick(REFS(target));
  const failed = gen.next() < 0.2;
  return {
    argv: [
      "land-check",
      `--operation=${receipt && gen.next() < 0.3 ? "queue" : "merge"}`,
      `--ref=${ref}`,
      "--risk=high",
      source === "state" ? "--forge-state=state.json" : `--adapter=${source}`,
      `--target=${target}`,
      ...(receipt ? ["--receipt=receipt.json"] : []),
    ],
    script: {
      read: [failed ? gen.pick(ERRORS) : range(gen, target)],
      has: [{ return: gen.next() < 0.95 }, { return: gen.next() < 0.95 }],
      state: [state(gen), state(gen)],
      admission: [
        gen.next() < 0.1
          ? { raise: ["ValueError", "queue status failed"], recovery: "orch.py land-check --plan" }
          : {},
      ],
      closing: [
        gen.next() < 0.08
          ? { raise: ["ValueError", "check GitHub access to closing references"] }
          : { return: gen.pick(ISSUES) },
      ],
    },
  };
}

/** `count` range reads from `seed`. */
export function operations(seed: number, count: number): RangeOp[] {
  const gen = generator(seed);
  return Array.from({ length: count }, () => rangeOp(gen));
}

const MAKE: Readonly<Record<string, (message: string) => Error>> = {
  ValueError: (message) => new PyValueError(message),
  LandingRetry: (message) => new LandingRetry(message),
  QueueOutcomeUnknown: (message) => new QueueOutcomeUnknown(message),
  OSError: (message) => new PyOSError(message),
};

/** Python's class name for `error`, most specific first, as the oracle's `kind`. */
export function pyKind(error: unknown): string {
  const kinds: [new (...args: never[]) => Error, string][] = [
    [QueueOutcomeUnknown, "QueueOutcomeUnknown"],
    [LandingRetry, "LandingRetry"],
    [PyOSError, "OSError"],
    [PyKeyError, "KeyError"],
    [PyTypeError, "TypeError"],
    [PyAttributeError, "AttributeError"],
    [PyValueError, "ValueError"],
  ];
  return kinds.find(([cls]) => error instanceof cls)?.[1] ?? `crash ${String(error)}`;
}

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;

/** The op's fakes on the TypeScript side, recording the calls Python's fakes record. A recovery goes
 * on the record the read hands the fake, as Python's fakes set it on the `a` they are given. */
export function rangeFakes(op: RangeOp): { ports: RangeReadPorts; calls: unknown[][] } {
  const calls: unknown[][] = [];
  const script = new Map<Fake, Step[]>(
    Object.entries(op.script).map(([name, steps]) => [name as Fake, [...steps]]),
  );
  const answer = (
    name: Fake,
    fallback: unknown,
    a?: Record<string, unknown>,
    read = false,
  ): unknown => {
    const entry = script.get(name)?.shift() ?? {};
    const recover = () => {
      if (entry.recovery === undefined) return;
      assert.ok(a !== undefined, `the ${name} fake takes no namespace`);
      a["_landing_recovery"] = entry.recovery;
    };
    if (entry.raise !== undefined) {
      const [cls, message] = entry.raise;
      if (read && entry.recovery !== undefined) throw new RecoverableError(message, entry.recovery);
      recover();
      throw (MAKE[cls] ?? ((text: string) => new Error(text)))(message);
    }
    recover();
    return entry.return === undefined ? fallback : entry.return;
  };
  const ports: RangeReadPorts = {
    read: (args) => {
      calls.push(["read", "read", args["adapter"], args["target"]]);
      return pyJsonLoads(JSON.stringify(answer("read", null, args, true))) as PyObject;
    },
    hasForgeRepo: (checkout, repo) => {
      calls.push(["has", checkout, repo]);
      return answer("has", true) as boolean;
    },
    oneCallState: (args) => {
      calls.push(["state", args["target"]]);
      return answer("state", ["a".repeat(40), "main", []], args) as [PyJson, PyJson, string[]];
    },
    adapterAdmission: (args, current) => {
      calls.push(["admission", current.get("head"), json(current.get("linked_issues"))]);
      answer("admission", null, args);
    },
    closingIssues: (ref, head, baseRef) => {
      calls.push(["closing", ref, head, baseRef]);
      return answer("closing", []) as string[];
    },
  };
  return { ports, calls };
}
