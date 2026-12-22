// Differential test of the retry, status and manual queue texts (F8.15-F8.17) against the Python
// oracle. Python parses each land-check argv with the real CLI parser and returns the namespace, so
// both sides render from the same input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import {
  FailedRequiredChecks,
  forgeQueueCheck,
  freshReceipt,
  landingRetry,
  LandingRetry,
  manualQueue,
  manualQueueCheck,
  PendingRequiredChecks,
  PyKeyError,
  PyValueError,
  QueueOutcomeUnknown,
  statusCommand,
} from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../../", import.meta.url)));
const reference = String.raw`
import contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
pre = core._landing_preflight
receipt = orch._sibling_module("orch_landing_queue_receipt")
landing = orch._sibling_module("orch_landing")
CLASSES = {"LandingRetry": landing.LandingRetry, "QueueOutcomeUnknown": landing.QueueOutcomeUnknown,
           "ValueError": ValueError, "KeyError": KeyError, "RuntimeError": RuntimeError}

def error(name, text):
    if name == "PendingRequiredChecks":
        return landing.PendingRequiredChecks(text, ["a", "b c"])
    if name == "FailedRequiredChecks":
        return landing.FailedRequiredChecks(text, ["d"])
    return CLASSES[name](text)

def call(fn, *args):
    try:
        return ["ok", fn(*args)]
    except Exception as exc:
        return ["raise", type(exc).__name__]

def texts(argv, extra, exc, current):
    try:
        with contextlib.redirect_stderr(io.StringIO()):
            ns = parser.parse_args(argv)
    except (SystemExit, Exception):
        return ["argv-error"]
    for name, value in extra.items():
        setattr(ns, name, value)
    plain = {k: v for k, v in vars(ns).items() if v is None or isinstance(v, (str, bool, int, list))}
    return ["ns", plain, {
        "fresh": call(pre._fresh_receipt, core, ns),
        "status": call(pre._status_command, core, ns),
        "retry": call(pre._landing_retry, core, ns, error(*exc)),
        "forge": call(receipt._forge_queue_check, ns, current),
        "manual": call(receipt._manual_queue_check, core, ns, current),
    }]

def manual(ref, head, land):
    out = io.StringIO()
    with contextlib.redirect_stdout(out):
        result = call(pre.manual_queue, core, ref, head, {"Land": land})
    return [result[0], out.getvalue()]

OPS = {"texts": texts, "manual": manual}
print(json.dumps([OPS[op[0]](*op[1:]) for op in json.load(sys.stdin)]))
`;

function python(ops: readonly unknown[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
    input: JSON.stringify(ops),
    maxBuffer: 256 * 1024 * 1024,
  });
  assert.equal(result.status, 0, result.stderr);
  return JSON.parse(result.stdout) as unknown[];
}

const DEFER = ["defer"];

/** One text, or the oracle's shape for a raise; a defer is counted, not compared. */
function call(fn: () => unknown): unknown {
  try {
    return ["ok", fn()];
  } catch (error) {
    if (error instanceof Defer) return DEFER;
    return ["raise", error instanceof Error ? error.name : typeof error];
  }
}

function thrown(name: string, text: string): Error {
  if (name === "PendingRequiredChecks") return new PendingRequiredChecks(text, ["a", "b c"]);
  if (name === "FailedRequiredChecks") return new FailedRequiredChecks(text, ["d"]);
  if (name === "LandingRetry") return new LandingRetry(text);
  if (name === "QueueOutcomeUnknown") return new QueueOutcomeUnknown(text);
  if (name === "ValueError") return new PyValueError(text);
  // `str(KeyError(text))` is the repr; only "changed before" is read, which the repr keeps.
  if (name === "KeyError") return new PyKeyError(text);
  return new Error(text);
}

type Current = { head: string; base_ref: string };

function texts(ns: LandArgs, exc: [string, string], current: Current): Record<string, unknown> {
  return {
    fresh: call(() => freshReceipt(ns)),
    status: call(() => statusCommand(ns)),
    retry: call(() => landingRetry(ns, thrown(...exc))),
    forge: call(() => forgeQueueCheck(ns, current)),
    manual: call(() => manualQueueCheck(ns, current)),
  };
}

function manual(ref: string, head: string, land: unknown): unknown {
  let out = "";
  const result = call(() => manualQueue(ref, head, land, (line) => (out += line + "\n")));
  return result === DEFER ? DEFER : ["ok", out];
}

const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const TEXT = pick(
  "PR-42",
  "github.com/o/r#12",
  "https://github.com/o/r/pull/12",
  "https:-github.com-o-r-pull-12",
  "a b",
  "it's",
  "",
  "--ref",
  "x;rm -rf",
  "caf\u00e9",
  "$HOME",
  "\t",
  "changed before",
);
// Path options and `--ref` cannot be blank, and `--repo` must be a checkout (the oracle runs at the root).
const PATH = TEXT.filter((text) => text.trim() !== "");
const SHA = pick("a".repeat(40), "B".repeat(40), "--ref", "");
const optional = <T>(value: fc.Arbitrary<T>) => fc.option(value, { nil: undefined, freq: 2 });

const OPTIONS = {
  "--repo": optional(pick(".", "./")),
  "--repo-name": optional(TEXT),
  "--base": optional(SHA),
  "--head": optional(SHA),
  "--available": optional(pick("claude:opus", "a,b")),
  "--ledger": optional(PATH),
  "--assets": optional(PATH),
  "--catalog": optional(PATH),
  "--now": optional(pick("2026-12-22T00:00:00Z")),
  "--target": optional(pick("github.com/o/r#12", "gitlab.com/g/p#3", "o/r#x", "", "a b")),
  "--merge-method": optional(pick("squash", "merge", "rebase")),
  "--attestation": optional(PATH),
  "--operation": optional(pick("queue", "merge")),
};
// The parser allows one of `--adapter` and `--forge-state`, and one of the two receipt flags.
const flag = (name: string, value: fc.Arbitrary<string>) =>
  value.map((text) => [`${name}=${text}`]);
const EXCLUSIVE = fc.tuple(
  fc.oneof(
    {
      weight: 4,
      arbitrary: flag("--adapter", pick("github", "/opt/adapter", "/opt/a b", "", "gitlab")),
    },
    { weight: 1, arbitrary: flag("--forge-state", PATH) },
    { weight: 1, arbitrary: fc.constant<string[]>([]) },
  ),
  fc.oneof(
    { weight: 2, arbitrary: flag("--receipt", PATH) },
    { weight: 1, arbitrary: flag("--write-receipt", PATH) },
    { weight: 1, arbitrary: fc.constant<string[]>([]) },
  ),
);

const EXTRA = fc.record(
  {
    _landing_retry_command: fc.oneof(
      { weight: 30, arbitrary: TEXT },
      { weight: 1, arbitrary: pick<unknown>(5, ["orch.py"]) },
    ),
    current_harness: TEXT,
    _repo_spelling: TEXT,
  },
  { requiredKeys: [] },
);
const ERRORS = pick(
  "LandingRetry",
  "QueueOutcomeUnknown",
  "PendingRequiredChecks",
  "FailedRequiredChecks",
  "ValueError",
  "KeyError",
  "RuntimeError",
);
const MESSAGE = pick("x", "range changed before the merge", "changed  before", "Changed before");

const TEXTS = fc
  .record({
    ref: fc.option(PATH, { nil: undefined, freq: 40 }),
    risk: fc.oneof({ weight: 30, arbitrary: pick("low", "medium", "high") }, pick("none")),
    harness: optional(TEXT),
    options: fc.record(OPTIONS, { requiredKeys: [] }),
    exclusive: EXCLUSIVE,
    status: fc.boolean(),
    extra: EXTRA,
    exc: fc.tuple(ERRORS, MESSAGE),
    current: fc.record({ head: SHA, base_ref: pick("main", "release/1.0", "a b") }),
  })
  .map(({ ref, risk, harness, options, exclusive, status, extra, exc, current }) => {
    const argv = [
      ...(harness === undefined ? [] : [`--harness=${harness}`]),
      "land-check",
      ...(ref === undefined ? [] : [`--ref=${ref}`]),
      `--risk=${risk}`,
      ...Object.entries(options).flatMap(([name, value]) =>
        value === undefined ? [] : [`${name}=${value}`],
      ),
      ...exclusive.flat(),
      ...(status ? ["--status"] : []),
    ];
    return ["texts", argv, extra, exc, current] as const;
  });

const MANUAL = fc
  .record({
    ref: pick(
      "github.com/o/r#12",
      "github.com/o-o/r.r#7",
      "github.com/o/r#abc",
      "github.com/o/r#12a",
      "github.com/o/r/x#12",
      "github.com:443/o/r#12",
      "gitlab.com/g/p#3",
      "GitHub.com/o/r#12",
      "github.com/o/r",
      "PR-42",
    ),
    head: pick("h".repeat(40), "a b", "line\nbreak", ""),
    land: fc.oneof(
      { weight: 30, arbitrary: TEXT },
      { weight: 6, arbitrary: pick<unknown>(null, "", 0, false, [], "  make \t land\u2003now ") },
      { weight: 1, arbitrary: pick<unknown>(5, true, ["land"], { a: 1 }) },
    ),
  })
  .map(({ ref, head, land }) => ["manual", ref, head, land] as const);

void test("the retry, status and manual queue texts match the Python oracle", () => {
  const ops = [
    ...fc.sample(TEXTS, { numRuns: 3200, seed: 617_90 }),
    ...fc.sample(MANUAL, { numRuns: 600, seed: 617_91 }),
  ];
  const expected = python(ops);
  const seen = new Map<string, number>();
  const count = (key: string) => seen.set(key, (seen.get(key) ?? 0) + 1);
  let [deferred, parsed] = [0, 0];
  for (const [index, op] of ops.entries()) {
    const want = expected[index] as unknown[];
    if (op[0] === "manual") {
      const got = manual(op[1], op[2], op[3]);
      if (got === DEFER) {
        assert.equal(want[0], "raise", JSON.stringify(op));
        deferred++;
        continue;
      }
      assert.deepEqual(got, want, JSON.stringify(op));
      count(String(want[1]).includes("status: gh api") ? "manual-gh" : "manual-timeline");
      continue;
    }
    if (want[0] !== "ns") continue;
    parsed++;
    const [, ns, answer] = want as [string, LandArgs, Record<string, unknown>];
    const got = texts(ns, op[3], op[4]);
    for (const [name, value] of Object.entries(got)) {
      if (value === DEFER) {
        deferred++;
        continue;
      }
      assert.deepEqual(value, answer[name], `${name} ${JSON.stringify(op)}`);
      const shown = (value as unknown[])[1];
      count(`${name}:${shown === null ? "null" : typeof shown}`);
    }
    const retry = (answer["retry"] as unknown[])[1];
    if (typeof retry === "string")
      count(retry === (answer["fresh"] as unknown[])[1] ? "retry-fresh" : "retry-command");
  }
  const total = parsed * 5 + 600;
  assert.ok(deferred < total * 0.05, `deferred ${String(deferred)} of ${String(total)}`);
  assert.ok(parsed >= 3000, `parsed ${String(parsed)}`);
  for (const [key, least] of [
    ["retry:null", 300],
    ["retry-fresh", 100],
    ["retry-command", 300],
    ["manual-gh", 100],
    ["manual-timeline", 100],
  ] as const)
    assert.ok((seen.get(key) ?? 0) >= least, `${key}: ${String(seen.get(key) ?? 0)}`);
});
