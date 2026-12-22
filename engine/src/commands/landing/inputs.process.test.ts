// Differential tests for the land-check inputs against the Python oracle: `_land_check_command`,
// `_orch_command`, `_one_call`, `_uses_landing_forge`, `_landing_fingerprint`, `land_check_cmd` up
// to the queue-confirmation hold (L0.1) and `_landing_inputs` up to the checkout (L1.1-L1.4).
// Python parses each argv with the real CLI parser and returns the namespace it decided on, so both
// sides decide on the same input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { Defer } from "../review/report-text.ts";
import {
  admissionPath,
  fingerprint,
  gateKey,
  HOLD,
  landCheckCommand,
  oneCall,
  orchCommand,
  preflightArgumentsStop,
  queueConfirmationStop,
  usesLandingForge,
} from "./entry.ts";
import type { Json, LandArgs, LandingStop } from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const LEDGER = "/b5-oracle/ledger.jsonl";
const reference = String.raw`
import argparse, contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
check = orch._sibling_module("orch_landing_check")
policy = orch._sibling_module("orch_landing_policy")
pre = core._landing_preflight
LEDGER = "/b5-oracle/ledger.jsonl"

class Passed(Exception):
    pass

def blocked(*args, **kwargs):
    raise Passed()

class Gate:
    path = LEDGER
    def __init__(self, a, gate_id, ref, root=None):
        self.key = [gate_id, ref]
        self.calls = []
    def hold(self, reason, action, record=True):
        self.calls.append([reason, action, record])
        return 3

@contextlib.contextmanager
def patched(target, **fakes):
    saved = {name: getattr(target, name) for name in fakes}
    for name, fake in fakes.items():
        setattr(target, name, fake)
    try:
        yield
    finally:
        for name, value in saved.items():
            setattr(target, name, value)

def parse(argv, extra):
    try:
        ns = parser.parse_args(argv)
    except (SystemExit, Exception):
        return None
    for name, value in extra.items():
        setattr(ns, name, value)
    return ns

def plain(ns):
    return {k: v for k, v in vars(ns).items() if v is None or isinstance(v, (str, bool, int, list))}

def copy(ns):
    return argparse.Namespace(**vars(ns))

def confirmation(ns):
    printed = []
    with patched(orch, _action=printed.append, _sibling_module=blocked), patched(check, _check_landing=blocked):
        try:
            return [check.land_check_cmd(core, copy(ns)), printed]
        except Passed:
            return ["passed", printed]

def inputs(ns):
    a, gates = copy(ns), []
    def factory(*args, **kwargs):
        gates.append(Gate(*args, **kwargs))
        return gates[-1]
    with patched(orch, _default_repo_dir=blocked):
        try:
            rc = policy._landing_inputs(core, a, gate_factory=factory)
        except Passed:
            rc = "passed"
    return [rc, gates[0].calls, vars(a).get("_landing_recovery"), vars(a).get("_admission_path"), gates[0].key]

def argv_op(argv, extra):
    ns = parse(argv, extra)
    if ns is None:
        return ["argv-error"]
    return ["ns", plain(ns), {
        "command": core._land_check_command(ns),
        "omit": core._land_check_command(ns, "--attestation", "a b.json", omit=("attestation", "ref", "repo")),
        "followups": core._orch_command(ns, "followups", "--done=r1", preserve=("repo",)),
        "one_call": pre._one_call(ns),
        "uses_forge": core._uses_landing_forge(ns),
        "confirmation": confirmation(ns),
        "inputs": inputs(ns),
    }]

OPS = {
    "argv": argv_op,
    "fingerprint": core._landing_fingerprint,
}

def run(op):
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            return ["ok", OPS[op[0]](*op[1:])]
    except Exception as exc:
        return ["crash", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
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

/** JSON with sorted keys, so dict order does not matter. */
function canon(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (typeof value === "object" && value !== null) {
    const entries = Object.entries(value).sort(([left], [right]) => (left < right ? -1 : 1));
    return `{${entries.map(([key, entry]) => `${JSON.stringify(key)}:${canon(entry)}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

const isDirectory = (path: unknown) =>
  typeof path === "string" && (statSync(path, { throwIfNoEntry: false })?.isDirectory() ?? false);

const stopCalls = (held: LandingStop) => [[held.lastReason, held.action, held.recorded !== null]];

function confirmation(ns: LandArgs): unknown {
  const held = queueConfirmationStop(ns);
  return held ? [held.rc, [held.action]] : ["passed", []];
}

function inputs(ns: LandArgs): unknown {
  const held = preflightArgumentsStop(ns, LEDGER, isDirectory(ns["repo"]));
  // Python sets the admission path after the --entry check and before the follow-up holds.
  const entryHeld = held?.action === HOLD + "use --entry with --clear-followup";
  const admission = oneCall(ns) && !entryHeld ? admissionPath(ns, LEDGER) : null;
  const key = gateKey(ns);
  return [
    held ? held.rc : "passed",
    held ? stopCalls(held) : [],
    held?.recovery ?? null,
    admission,
    [key.id, key.ref],
  ];
}

const argvResults = (ns: LandArgs) => ({
  command: landCheckCommand(ns),
  omit: landCheckCommand(ns, ["--attestation", "a b.json"], ["attestation", "ref", "repo"]),
  followups: orchCommand(ns, "followups", ["--done=r1"], ["repo"]),
  one_call: oneCall(ns),
  uses_forge: usesLandingForge(ns),
  confirmation: confirmation(ns),
  inputs: inputs(ns),
});

type Op = readonly [string, ...unknown[]];
const LOCAL: Record<string, (...args: unknown[]) => unknown> = {
  fingerprint: (value) => fingerprint(value as Json),
};

/** The local answer for one op, given the oracle's namespace for argv ops. */
function local(op: Op, want: unknown): unknown {
  try {
    if (op[0] === "argv") {
      const answer = (want as unknown[])[1] as unknown[];
      return [
        "ok",
        answer[0] === "ns" ? ["ns", answer[1], argvResults(answer[1] as LandArgs)] : answer,
      ];
    }
    return ["ok", LOCAL[op[0]]?.(...op.slice(1))];
  } catch (error) {
    if (error instanceof Defer) return ["defer"];
    return ["crash"];
  }
}

const sha = (char: string) => char.repeat(40);
const pick = <T>(...values: T[]) => fc.constantFrom(...values);
const flag = (name: string, value: string | undefined) =>
  value === undefined ? [] : [name, value];

type Argv = {
  harness?: string | undefined;
  ref?: string;
  repoName?: string | undefined;
  repo?: string;
  base?: string | undefined;
  head?: string | undefined;
  attestation?: string | undefined;
  source?: readonly string[];
  target?: string | undefined;
  receipt?: readonly string[];
  operation?: string | undefined;
  confirmation?: string | undefined;
  method?: string | undefined;
  clear?: string | undefined;
  entry?: string | undefined;
  plan?: boolean;
  status?: boolean;
};

function argv(options: Argv): string[] {
  return [
    ...flag("--harness", options.harness),
    "land-check",
    "--ref",
    options.ref ?? "PR-1",
    "--risk",
    "low",
    "--repo",
    options.repo ?? root,
    ...flag("--repo-name", options.repoName),
    ...flag("--base", options.base),
    ...flag("--head", options.head),
    ...flag("--attestation", options.attestation),
    ...(options.source ?? []),
    ...flag("--target", options.target),
    ...(options.receipt ?? []),
    ...flag("--operation", options.operation),
    ...flag("--queue-confirmation", options.confirmation),
    ...flag("--merge-method", options.method),
    ...flag("--clear-followup", options.clear),
    ...flag("--entry", options.entry),
    ...(options.plan === true ? ["--plan"] : []),
    ...(options.status === true ? ["--status"] : []),
  ];
}

const argvArb: fc.Arbitrary<Argv> = fc.record({
  harness: pick(undefined, undefined, "codex"),
  ref: pick("PR-1", "github.com/o/r#12", "it's"),
  repoName: pick(undefined, undefined, "alias"),
  repo: pick(root, "."),
  base: pick(undefined, sha("c"), "abc"),
  head: pick(undefined, sha("a"), sha("A"), "a".repeat(64), "abc"),
  attestation: pick(undefined, "att.json", "missing.json", "bad.json", "list.json"),
  source: pick(
    [],
    [],
    ["--adapter", "github"],
    ["--adapter", "./adapter"],
    ["--forge-state", "state.json"],
  ),
  target: pick(undefined, "github.com/o/r#12", "gitlab.example:8443/g/sub/r#7"),
  receipt: pick([], [], ["--write-receipt", "r.json"], ["--receipt", "r.json"]),
  operation: pick(undefined, undefined, "queue", "merge"),
  confirmation: pick(undefined, undefined, "pending", "not-admitted"),
  method: pick(undefined, undefined, "squash"),
  clear: pick(undefined, undefined, "issue-1"),
  entry: pick(undefined, undefined, "e1"),
  plan: fc.boolean(),
  status: fc.boolean(),
});
// The CLI refuses empty path options; namespaces built in-process can still carry them.
const extraArb = fc.oneof(
  pick({}),
  pick(
    "attestation",
    "receipt",
    "write_receipt",
    "adapter",
    "target",
    "clear_followup",
    "entry",
    "current_harness",
  ).map((name) => ({ [name]: "" })),
  pick<Record<string, unknown>>(
    { repo: "/nonexistent-b5" },
    { _repo_spelling: 7 },
    { receipt: true },
    { status: "x" },
    { operation: "" },
    { operation: true },
  ),
);

const confirmed: Argv = {
  confirmation: "pending",
  receipt: ["--receipt", "r.json"],
  operation: "merge",
  source: ["--adapter", "./adapter"],
  head: sha("a"),
};
const oneCallClear: Argv = { operation: "merge", clear: "issue-1", target: "github.com/o/r#12" };

// The flag sets the gate stories pass to land-check (recorded over all 174 stories, 2026-12-21).
const RECORDED = [
  "available base catalog head ledger ref repo risk",
  "available base catalog harness head ledger ref repo risk",
  "base catalog head ledger ref repo repo-name risk",
  "available base catalog head ledger ref repo repo-name risk",
  "available base catalog forge-state head ledger ref repo risk target write-receipt",
  "adapter available base catalog head ledger operation ref repo risk target",
  "available catalog harness head ledger ref repo risk",
  "adapter available base catalog harness head ledger operation ref repo risk target",
  "available base catalog ledger ref repo risk",
  "available base catalog head ledger plan ref repo risk",
  "adapter available base catalog head ledger operation receipt ref repo risk target",
  "available base catalog forge-state harness head ledger ref repo risk target write-receipt",
  "adapter available base catalog head ledger ref repo risk target write-receipt",
  "adapter available base catalog head ledger receipt ref repo risk status target",
  "available catalog head ledger ref repo risk",
];
const VALUES: Record<string, string | undefined> = {
  adapter: "./adapter",
  available: "a:b",
  base: sha("c"),
  catalog: "catalog.yaml",
  "forge-state": "state.json",
  head: sha("a"),
  ledger: "ledger.jsonl",
  ref: "example#7",
  repo: root,
  "repo-name": "checkout",
  risk: "low",
  target: "github.com/o/r#12",
  "write-receipt": "r.json",
  receipt: "r.json",
};

/** The recorded flag sets with fixed values, under each operation they were seen with. */
const recorded = (): Op[] =>
  RECORDED.flatMap((set) => {
    const names = set.split(" ");
    const harness = names.includes("harness") ? ["--harness", "codex"] : [];
    const flags = names
      .filter((name) => name !== "harness" && name !== "operation")
      .flatMap((name) => {
        const value = VALUES[name];
        return value === undefined ? [`--${name}`] : [`--${name}`, value];
      });
    const operations = names.includes("operation") ? ["merge", "queue"] : [undefined];
    return operations.map((operation): Op => [
      "argv",
      [...harness, "land-check", ...flags, ...flag("--operation", operation)],
      {},
    ]);
  });

/** Each decision's passing case and one flip per condition. */
function argvBoundaries(): Op[] {
  const cases: Argv[] = [
    confirmed,
    ...[
      { receipt: [] },
      { operation: "queue" },
      { source: [] },
      { source: ["--adapter", "github"] },
      { source: ["--adapter", ""] },
      { status: true },
      { plan: true },
      { head: undefined },
      { head: "abc" },
      { head: sha("A") },
      { head: "a".repeat(64) },
      { confirmation: undefined },
    ].map((flip) => ({ ...confirmed, ...flip })),
    { entry: "e1" },
    { entry: "e1", clear: "issue-1" },
    { entry: "", clear: undefined },
    oneCallClear,
    { ...oneCallClear, entry: "e1" },
    { ...oneCallClear, source: ["--adapter", "./adapter"] },
    { ...oneCallClear, source: ["--forge-state", "state.json"], target: undefined },
    { ...oneCallClear, source: ["--forge-state", "state.json"], entry: "e1" },
    { ...oneCallClear, receipt: ["--receipt", "r.json"] },
    { clear: "", operation: "queue" },
    { clear: "issue-1", operation: undefined },
    { operation: "merge", target: "github.com/o/r#12", harness: "codex" },
  ];
  return cases.flatMap((options): Op[] => [
    ["argv", argv(options), {}],
    ["argv", argv(options), { repo: "/nonexistent-b5" }],
  ]);
}

const jsonValue = fc.oneof(
  pick<unknown>(
    "é",
    "\u2028",
    "\x00\x1f\x7f",
    '"\\\b\f\n\r\t',
    "\u{1f600}",
    null,
    true,
    0,
    -1,
    2 ** 53,
    [],
    {},
  ),
  fc.dictionary(pick("b", "a", "é", "B", "\u{1f600}"), pick<unknown>("x", 1, null, 1.5), {
    maxKeys: 3,
  }),
);
const unusual = (text: string) =>
  Array.from(text).some((char) => (char.codePointAt(0) ?? 0) > 0x7f) ||
  text.includes("1.5") ||
  text.includes("9007199254740992");
const sample = <T>(arb: fc.Arbitrary<T>, numRuns: number, seed: number) =>
  fc.sample(arb, { numRuns, seed });

void test("land-check inputs match the Python oracle on a fresh corpus", () => {
  const ops: Op[] = [
    ...argvBoundaries(),
    ...sample(fc.tuple(argvArb, extraArb), 900, 617_51).map(([o, extra]): Op => [
      "argv",
      argv(o),
      extra,
    ]),
    ...sample(jsonValue, 300, 617_55).map((value): Op => ["fingerprint", value]),
  ].map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const corpus = recorded();
  ops.push(...corpus.map((op) => JSON.parse(JSON.stringify(op)) as Op));
  const expected = python(ops);
  // Every recorded flag set parses and passes the input holds, as it did in its story.
  for (const [index, want] of expected.slice(-corpus.length).entries()) {
    const answer = (want as [string, [string, unknown, { inputs: unknown[] }]])[1];
    assert.equal(
      answer[0] === "ns" && answer[2].inputs[0],
      "passed",
      JSON.stringify(corpus[index]),
    );
  }
  let deferred = 0;
  for (const [index, op] of ops.entries()) {
    const want = expected[index];
    const actual = local(op, want);
    if (canon(actual) === '["defer"]') {
      deferred++;
      assert.ok(unusual(JSON.stringify(op)), JSON.stringify(op));
      continue;
    }
    const crash = Array.isArray(want) && want[0] === "crash";
    assert.equal(canon(actual), canon(crash ? ["crash"] : want), JSON.stringify(op));
  }
  assert.ok(deferred < ops.length * 0.1, `${deferred} of ${ops.length} deferred`);
  const oracle = JSON.stringify(expected);
  // Every input is one the CLI can reach, so the oracle never crashes on it.
  assert.ok(!oracle.includes('["crash",'), "the oracle crashed");
  const refused = oracle.split('"argv-error"').length - 1;
  assert.ok(refused < ops.length * 0.05, `${refused} of ${ops.length} argv refused`);
  assert.ok(oracle.includes('"passed"'), "passed");
  // The corpus reaches every hold of each decision.
  for (const text of [
    "use --queue-confirmation with",
    "use --entry with --clear-followup",
    "clear the follow-up in a separate preflight",
    "before consuming a receipt",
    "pass a readable checkout with --repo-dir",
    "--write-receipt /b5-oracle/ledger.jsonl.landing-",
  ])
    assert.ok(oracle.includes(JSON.stringify(text).slice(1, -1)), text);
});
