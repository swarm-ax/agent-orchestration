// Differential tests for the live review signal against the Python oracle: `ForgeItem.parse`,
// `_review_signal`, `status_refresh`, `_same_forge_range` and `_live_signal` (cases L2.1-L2.8).
// Python parses each argv with the real CLI parser and returns the namespace it decided on, so both
// sides decide on the same input.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import type { YamlValue } from "../../core/yaml.ts";
import { Defer, expandUser } from "../review/report-text.ts";
import {
  forgeRef,
  LandingError,
  liveSignal,
  parseForgeItem,
  reviewSignal,
  sameForgeRange,
} from "./entry.ts";
import type {
  ForgeRange,
  Json,
  JsonObject,
  LandArgs,
  LandingAdapter,
  LandingStop,
} from "./entry.ts";

const root = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
/** Both sides expand `~/` against this home; `~user/` is Python's alone. */
const HOME = "/home/u";
const reference = String.raw`
import argparse, contextlib, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
parser = orch._sibling_module("orch_cli").build_parser(core)
policy = orch._sibling_module("orch_landing_policy")
pre = core._landing_preflight

class Gate:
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

def reader(files):
    def read_json(path):
        if path not in files:
            raise OSError(path)
        if files[path] == "<invalid>":
            raise ValueError(path)
        return files[path]
    return read_json

def signal_op(argv, assets, parsed, prepared, read, files, extra={}):
    ns = parse(argv, extra)
    if ns is None:
        return ["argv-error"]
    a, gate = copy(ns), Gate(ns, "land-check", None)
    item = core.ForgeItem(prepared["item"]["repo"], prepared["item"]["itemId"]) if prepared else None
    landing = core.LandingPreflight(item, prepared["state"], {}, None) if prepared else None
    preflight = argparse.Namespace(gate=gate, item=item, loaded={"parsed": parsed}, prepared=landing, replay=copy(ns))
    calls = []
    def forge_call(a, operation, attestation=None):
        # The port takes "" for no --target.
        calls.append([operation, a.target or "", attestation])
        if read is None:
            raise AssertionError("unexpected adapter read")
        if read[0] == "error":
            raise ValueError(read[1])
        return read[1]
    with patched(orch, _landing_forge_call=forge_call, _read_json=reader(files)):
        result = policy._live_signal(core, a, preflight, assets)
    outcome = ["hold", result, gate.calls] if isinstance(result, int) else ["signal", list(result)]
    return ["ns", plain(ns), outcome, calls]

def item_op(text):
    item = core.ForgeItem.parse(text)
    return None if item is None else [item.repo, item.item_id, item.ref]

OPS = {
    "item": item_op,
    "signal": signal_op,
    "review_signal": policy._review_signal,
    "same": pre._same_forge_range,
}

def decode(value):
    """{"$json": text} is what json.loads reads from text, so no number is rounded on the way in."""
    if isinstance(value, list):
        return [decode(entry) for entry in value]
    if isinstance(value, dict):
        if list(value) == ["$json"]:
            return json.loads(value["$json"])
        return {key: decode(entry) for key, entry in value.items()}
    return value

def run(op):
    try:
        with contextlib.redirect_stdout(io.StringIO()):
            return ["ok", OPS[op[0]](*decode(op[1:]))]
    except Exception as exc:
        return ["crash", type(exc).__name__]

print(json.dumps([run(op) for op in json.load(sys.stdin)]))
`;

function python(ops: readonly unknown[]): unknown[] {
  const result = spawnSync("python3", ["-c", reference], {
    cwd: root,
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME, AO_NO_DAEMON: "1", PYTHONIOENCODING: "utf-8" },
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

function toYaml(value: unknown): YamlValue {
  if (Array.isArray(value)) return value.map(toYaml);
  if (typeof value === "object" && value !== null)
    return new Map(Object.entries(value).map(([key, entry]) => [key, toYaml(entry)]));
  return value as YamlValue;
}

const stopCalls = (held: LandingStop) => [[held.lastReason, held.action, held.recorded !== null]];

type Read = readonly ["state", ForgeRange] | readonly ["error", string] | null;
type PreparedJson = { item: { repo: string; itemId: string }; state: ForgeRange } | null;

function adapterFor(read: Read, calls: unknown[]): LandingAdapter {
  const unused = () => {
    throw new Error("unused");
  };
  return {
    read: (target, attestation) => {
      calls.push(["read", target, attestation ?? null]);
      if (read === null) throw new Error("unexpected adapter read");
      if (read[0] === "error") throw new LandingError(read[1]);
      return read[1];
    },
    queue: unused,
    queueRecovery: unused,
  };
}

function signalOutcome(ns: LandArgs, args: readonly unknown[]): unknown[] {
  const [assets, parsed, prepared, read, files] = args as [
    unknown,
    JsonObject,
    PreparedJson,
    Read,
    Record<string, Json>,
  ];
  const calls: unknown[] = [];
  const result = liveSignal({
    a: ns,
    replay: ns,
    assets: toYaml(assets) as Map<string, YamlValue>,
    policy: parsed,
    prepared,
    adapter: adapterFor(read, calls),
    readJson: (path) => {
      const full = expandUser(path, HOME);
      // A read error either way: Python raises OSError and ValueError, and both read as no attestation.
      if (!(full in files) || files[full] === "<invalid>") throw new SyntaxError(full);
      return files[full];
    },
  });
  const outcome =
    "rc" in result
      ? ["hold", result.rc, stopCalls(result)]
      : ["signal", [result.signal, result.attestation, result.adapterAttestation]];
  return [outcome, calls];
}

type Op = readonly [string, ...unknown[]];
const LOCAL: Record<string, (...args: unknown[]) => unknown> = {
  item: (text) => {
    const item = parseForgeItem(text as string);
    return item ? [item.repo, item.itemId, forgeRef(item)] : null;
  },
  review_signal: (value) => reviewSignal(value) ?? null,
  same: (left, right) => sameForgeRange(left as ForgeRange, right as ForgeRange),
};

/** `{"$json": text}` is what `JSON.parse` reads from text, as the oracle's `decode` does with `json.loads`. */
function decode(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(decode);
  if (typeof value !== "object" || value === null) return value;
  const entries = Object.entries(value);
  const [first] = entries;
  if (entries.length === 1 && first?.[0] === "$json") return JSON.parse(String(first[1]));
  return Object.fromEntries(entries.map(([key, entry]) => [key, decode(entry)]));
}

/** The local answer for one op, given the oracle's namespace for signal ops. */
function local(encoded: Op, want: unknown): unknown {
  try {
    if (Array.isArray(want) && want[0] === "crash") return ["crash"];
    const op = decode(encoded) as Op;
    if (op[0] === "signal") {
      const answer = (want as unknown[])[1] as unknown[];
      if (answer[0] !== "ns") return ["ok", answer];
      const ns = answer[1] as LandArgs;
      return ["ok", ["ns", ns, ...signalOutcome(ns, op.slice(2))]];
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
  attestation?: string | undefined;
  source?: readonly string[];
  target?: string | undefined;
};

const COMMAND = ["land-check", "--ref", "PR-1", "--risk", "low", "--repo", root];
const argv = (options: Argv): string[] => [
  ...flag("--harness", options.harness),
  ...COMMAND,
  ...flag("--attestation", options.attestation),
  ...(options.source ?? []),
  ...flag("--target", options.target),
];

const argvArb: fc.Arbitrary<Argv> = fc.record({
  harness: pick(undefined, undefined, "codex"),
  attestation: pick(
    undefined,
    "att.json",
    "missing.json",
    "bad.json",
    "list.json",
    "~/att.json",
    "~root/att.json",
  ),
  source: pick(
    [],
    [],
    ["--adapter", "github"],
    ["--adapter", "./adapter"],
    ["--forge-state", "state.json"],
  ),
  target: pick(undefined, "github.com/o/r#12", "gitlab.example:8443/g/sub/r#7"),
});

const STATE: ForgeRange = {
  repo: "github.com/o/r",
  target: "github.com/o/r#12",
  base: sha("c"),
  base_ref: "main",
  head: sha("a"),
};
const TEMPLATE = "status:review/cross-family/<PR>";
const signalValue = pick("none", "label:approved", "status:ci", TEMPLATE);
const preferenceArb = fc.oneof(
  pick({}, { preferences: [] }, { preferences: { review: "x" } }),
  pick(
    null,
    "none",
    "label:approved",
    "status:ci",
    TEMPLATE,
    "status:review/cross-family/5",
    "label:",
  ).map((value) => ({ preferences: { review: { signal: value } } })),
  pick<unknown>("label: x", 5, "bogus", "status:ci\t", "label:\x7f").map((value) => ({
    preferences: { review: { signal: value } },
  })),
);
const itemIdArb = pick("12", "12", "7", "012", "abc");
/** The prepared range with one effect coordinate changed. */
const MOVED: readonly ForgeRange[] = [
  { ...STATE, repo: "github.com/o/s" },
  { ...STATE, target: "github.com/o/r#13" },
  { ...STATE, base: sha("d") },
  { ...STATE, base_ref: "stack/parent" },
  { ...STATE, head: sha("b") },
  { ...STATE, merge_queue: true },
  { ...STATE, merge_queue: false },
  { ...STATE, linked_issues: ["github.com/o/r#1"] },
  { ...STATE, linked_issues: [] },
  { ...STATE, draft: true },
  { ...STATE, draft: false },
];
/** Reads Python counts as the prepared range: extra fields and a null draft. */
const SAME: readonly ForgeRange[] = [
  STATE,
  { ...STATE, checks: [{ name: "ci" }], body: "text" },
  { ...STATE, draft: null },
];
const readArb = fc.oneof(
  pick<Read>(null, ["error", "adapter read failed"]),
  pick(...SAME, ...MOVED).map((state): Read => ["state", state]),
);
const attestationArb = fc.record(
  {
    signal: pick<unknown>(
      "label:approved",
      "status:ci",
      "status:review/cross-family/12",
      "none",
      3,
    ),
    head: pick(sha("a"), sha("b")),
    target: pick("github.com/o/r#12", "github.com/o/r#7"),
  },
  { requiredKeys: [] },
);
// The forge range is prepared exactly when an adapter or forge state reads it.
const signalArb = fc
  .tuple(
    argvArb,
    preferenceArb,
    fc.oneof(
      pick({}),
      signalValue.map((value) => ({ "Review-signal": value })),
    ),
    itemIdArb,
    readArb,
    attestationArb,
    // The CLI refuses empty path options; namespaces built in-process can still carry them.
    pick<Record<string, string>>({}, {}, {}, { adapter: "" }, { attestation: "" }),
  )
  .map(([options, assets, parsed, itemId, read, attestation, extra]): Op => [
    "signal",
    argv(options),
    assets,
    parsed,
    (options.source?.length ?? 0) > 0 ? { item: { repo: STATE.repo, itemId }, state: STATE } : null,
    read,
    { ...FILES, "att.json": attestation, [`${HOME}/att.json`]: attestation },
    extra,
  ]);

const FILES = { "bad.json": "<invalid>", "list.json": [1] };
const ATTESTED = {
  signal: "status:review/cross-family/12",
  head: sha("a"),
  target: "github.com/o/r#12",
};
type SignalCase = {
  options?: Argv | undefined;
  /** The prepared range; STATE by default. */
  state?: JsonObject | undefined;
  assets?: unknown;
  parsed?: JsonObject | undefined;
  itemId?: string | null | undefined;
  read?: Read | undefined;
  attestation?: unknown;
};

const STATUS: SignalCase = {
  options: {
    attestation: "att.json",
    source: ["--forge-state", "state.json"],
    target: STATE.target,
  },
  parsed: { "Review-signal": TEMPLATE },
  itemId: "12",
  read: ["state", STATE],
  attestation: ATTESTED,
};
const ADAPTER = { ...STATUS.options, source: ["--adapter", "./adapter"] };
const LABEL = { ...STATUS, parsed: { "Review-signal": "label:approved" }, options: ADAPTER };
const LABEL_ATTESTED = { ...ATTESTED, signal: "label:approved" };
/** Nested fields the adapter must receive intact. */
const STATUSES = [{ context: "ci", state: "success", checks: [{ name: "a", conclusion: null }] }];

const caseOp = (c: SignalCase): Op => [
  "signal",
  argv(c.options ?? {}),
  c.assets ?? {},
  c.parsed ?? {},
  typeof c.itemId === "string"
    ? { item: { repo: STATE.repo, itemId: c.itemId }, state: c.state ?? STATE }
    : null,
  c.read ?? null,
  {
    ...FILES,
    "att.json": (c.attestation ?? {}) as Json,
    [`${HOME}/att.json`]: (c.attestation ?? {}) as Json,
  },
];

/** L2's passing status and label cases, and one flip per condition. */
function signalBoundaries(): Op[] {
  const [status, adapter, label, labelAttested] = [STATUS, ADAPTER, LABEL, LABEL_ATTESTED];
  const cases: SignalCase[] = [
    status,
    ...[
      { attestation: { ...ATTESTED, signal: "status:review/cross-family/7" } },
      { attestation: { ...ATTESTED, head: sha("b") } },
      { attestation: { ...ATTESTED, target: "github.com/o/r#7" } },
      { options: { ...status.options, attestation: "missing.json" } },
      { itemId: "012" },
      { itemId: null, options: { attestation: "att.json" } },
      { options: { ...status.options, source: ["--adapter", "github"] } },
      { options: adapter },
      { options: adapter, read: ["state", { ...STATE, head: sha("b") }] as const },
      { options: adapter, read: ["error", "adapter read failed"] as const },
      { parsed: {}, assets: { preferences: { review: { signal: TEMPLATE } } } },
      { parsed: {}, assets: { preferences: { review: { signal: null } } } },
    ].map((flip) => ({ ...status, ...flip })),
    { ...label, attestation: labelAttested },
    { ...label, attestation: { ...labelAttested, statuses: STATUSES } },
    { ...label, attestation: ATTESTED },
    { ...label, attestation: labelAttested, read: ["error", "adapter read failed"] },
    { ...label, attestation: labelAttested, read: ["state", { ...STATE, draft: true }] },
    { ...label, attestation: labelAttested, options: status.options },
    { ...label, parsed: { "Review-signal": "none" } },
    ...[...SAME, ...MOVED].map((state) => ({
      ...label,
      attestation: labelAttested,
      read: ["state", state] as const,
    })),
    ...DRAFTS.map(([prepared, read]) => ({
      ...label,
      attestation: labelAttested,
      state: { ...STATE, draft: prepared },
      read: ["state", { ...STATE, draft: read }] as Read,
    })),
    { ...label, attestation: labelAttested, options: { ...adapter, attestation: "~/att.json" } },
    {
      ...label,
      attestation: labelAttested,
      options: { ...adapter, attestation: "~root/att.json" },
    },
    { ...status, options: { ...status.options, attestation: "~/att.json" } },
  ];
  return cases.map(caseOp);
}

const signalText = fc.oneof(
  pick(
    "none",
    "None",
    "label:a ",
    "label: a",
    "status:ci\t",
    TEMPLATE,
    "status:review/cross-family/12",
    "label:",
    "status:",
    "label",
    ":x",
  ),
  fc
    .tuple(
      pick("status:", "label:", "other:", ""),
      fc.string({ unit: pick("a", " ", "\t", "<PR>", ":", "\x7f", "é", "~"), maxLength: 5 }),
    )
    .map(([kind, name]) => kind + name),
  pick<unknown>(null, 5, true, ["label:x"]),
);
const itemText = fc.oneof(
  pick(
    "github.com/o/r#12",
    "GitHub.com/O/R#12",
    "github.com/O/R.git#1",
    "host:443/g/r#a.b",
    "host:0443/g/r.git#x",
    "host:8443/g/s/r#7",
    "host/r#1",
    "host/g/r#",
    "host/g/r#-1",
    "host/g/r#1\n",
    "host:/g/r#1",
    "-host/g/r#1",
  ),
  fc.string({ unit: pick("a", "/", "#", ":", "4", "3", ".", "G", "~", "_", "é"), maxLength: 14 }),
);
/** Draft pairs Python compares as equal or not: `True == 1`, `False == 0`, `0 != None`. */
const DRAFTS: readonly (readonly [Json, Json])[] = [
  [true, 1],
  [false, 0],
  [0, null],
  [1, 2],
  [
    { a: 1, b: [true] },
    { b: [1], a: 1 },
  ],
  [{ a: 1 }, { a: 1, b: 2 }],
  [[1], { 0: 1 }],
  [[1], { 0: 1, length: 1 }],
  [{ a: null }, { b: null }],
  [{ a: 1 }, { a: 2 }],
  ["false", false],
];
const ISSUES = ["github.com/o/r#1", "github.com/o/r#2"];
const rangeArb = fc.record({
  repo: pick(STATE.repo, "github.com/o/s"),
  target: pick(STATE.target, "github.com/o/r#13"),
  base: pick(STATE.base, sha("d")),
  base_ref: pick(STATE.base_ref, "stack/parent"),
  head: pick(sha("a"), sha("b")),
  draft: pick<Json | undefined>(undefined, true, false, null, 1, 0, { a: 1 }),
  merge_queue: pick(undefined, true, false),
  linked_issues: pick(undefined, [], ISSUES.slice(0, 1), ISSUES, ISSUES.toReversed()),
  checks: pick(undefined, [], [{ name: "ci" }]),
});
/** One coordinate changed at a time, both ways round, and the pairs Python counts as equal. */
const samePairs = (): Op[] => [
  ...[...SAME, ...MOVED].flatMap((state): Op[] => [
    ["same", STATE, state],
    ["same", state, STATE],
  ]),
  ...DRAFTS.map(([left, right]): Op => [
    "same",
    { ...STATE, draft: left },
    { ...STATE, draft: right },
  ]),
];

const unusual = (text: string) =>
  Array.from(text).some((char) => (char.codePointAt(0) ?? 0) > 0x7f) ||
  text.includes("~root/") ||
  text.includes("1.5") ||
  text.includes("9007199254740992");
const sample = <T>(arb: fc.Arbitrary<T>, numRuns: number, seed: number) =>
  fc.sample(arb, { numRuns, seed });

void test("the live review signal matches the Python oracle on a fresh corpus", () => {
  const ops: Op[] = [
    ...signalBoundaries(),
    ...samePairs(),
    ...sample(signalArb, 1500, 617_52),
    ...sample(signalText, 400, 617_53).map((value): Op => ["review_signal", value]),
    ...sample(itemText, 400, 617_54).map((text): Op => ["item", text]),
    ...sample(fc.tuple(rangeArb, rangeArb), 300, 617_56).map(([l, r]): Op => ["same", l, r]),
  ].map((op) => JSON.parse(JSON.stringify(op)) as Op);
  const expected = python(ops);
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
  for (const marker of [
    '["signal",["label:approved",{',
    '["signal",["status:review/cross-family/12",{',
    '[["read","github.com/o/r#12",{"signal":"label:approved",',
    `"target":"github.com/o/r#12","statuses":${JSON.stringify(STATUSES)}}]]`,
  ])
    assert.ok(oracle.includes(marker), marker);
  // A `~/` attestation is read from HOME on both sides: the status case passes with it.
  const home = ops.findIndex((op) => JSON.stringify(op).includes('"~/att.json","--forge-state"'));
  assert.ok(canon(expected[home]).includes('["signal",["status:review/cross-family/12",{'), "~/");
  // The corpus reaches every hold of the decision.
  for (const text of [
    "repair preferences.review.signal",
    "pass --target HOST/REPO#NUMBER",
    "use a trusted executable adapter",
    "refresh the live review status",
    "supply a current review attestation",
    "hold landing; adapter read failed",
    "hold landing; forge range changed while verifying",
  ])
    assert.ok(oracle.includes(JSON.stringify(text).slice(1, -1)), text);
});

/** `{"$json": text}`: each side parses `text` itself, so Python sees the integers JSON.parse rounds. */
const raw = (text: string): JsonObject => ({ $json: text });
const rangeText = (draft: string) => raw(`${JSON.stringify(STATE).slice(0, -1)},"draft":${draft}}`);
const attestedText = (extra: string) =>
  raw(`${JSON.stringify(LABEL_ATTESTED).slice(0, -1)},${extra}}`);
const [BIG, BIGGER] = ["9007199254740992", "9007199254740993"];

void test("numbers JSON.parse rounds and deep nesting defer, from texts both sides parse", () => {
  const nested = (depth: number) => "[".repeat(depth) + "0" + "]".repeat(depth);
  const forged: Read = ["state", rangeText(BIGGER) as ForgeRange];
  // Each op with the Python answers it may get; TypeScript must defer on every one.
  const cases: (readonly [Op, readonly string[]])[] = [
    [["same", rangeText(BIG), rangeText(BIGGER)], ['["ok",false]']],
    [["same", rangeText(BIGGER), rangeText(BIGGER)], ['["ok",true]']],
    [["same", rangeText(`[{"a":${BIGGER}}]`), rangeText(`[{"a":${BIG}}]`)], ['["ok",false]']],
    [["same", rangeText("1e400"), rangeText("1e400")], ['["ok",true]']],
    // Python's own bound depends on its version: it answers or raises RecursionError.
    [
      ["same", rangeText(nested(5000)), rangeText(nested(5000))],
      ['["ok",true]', '["crash",'],
    ],
    [
      caseOp({ ...LABEL, attestation: LABEL_ATTESTED, state: rangeText(BIG), read: forged }),
      ["hold landing; forge range changed while verifying"],
    ],
    [caseOp({ ...LABEL, attestation: attestedText(`"n":${BIGGER}`) }), ['["signal",["label:']],
    [
      caseOp({ ...LABEL, attestation: attestedText(`"statuses":[{"id":${BIGGER}}]`) }),
      ['["signal",["label:'],
    ],
  ];
  const safe: Op = ["same", rangeText("9007199254740991"), rangeText("9007199254740991")];
  const expected = python([...cases.map(([op]) => op), safe]);
  for (const [index, [op, answers]] of cases.entries()) {
    const want = canon(expected[index]);
    assert.ok(
      answers.some((answer) => want.includes(answer)),
      `${answers.join("|")}: ${want}`,
    );
    // A crash in Python still has to defer here, not crash or answer.
    const actual = local(op, op[0] === "same" ? ["ok"] : expected[index]);
    assert.deepEqual(actual, ["defer"], JSON.stringify(op).slice(0, 160));
  }
  assert.equal(canon(local(safe, ["ok"])), canon(expected[cases.length]));
  assert.equal(canon(expected[cases.length]), '["ok",true]');
});
