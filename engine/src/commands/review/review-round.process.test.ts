// Differential test against the Python oracle for the review-round command (B4f4b): review_round_cmd
// and _review_round from the compatibility hold to _finish_recording, and _round_policy alone. Python
// parses each argv with the real CLI parser and both sides decide on the namespace it returns.
import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import fc from "fast-check";

import { parseAssets } from "../../core/assets.ts";
import { escalationThreshold, runReviewRound } from "./entry.ts";
import type { Row } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { body, policy, report, round, roundPorts, temp } from "./round-harness.process.test.ts";
import type { State, Turn } from "./round-harness.process.test.ts";
import { A, B, C, compare, python, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

const URL = "https://github.com/o/r/pull/7";
const CANDIDATE = { written: false, extra: { candidate_sha256: "f".repeat(64) } };
/** What `reviewed_range` returns for a range on the checkout. */
const RANGE = { base: A, head: B, dirty: false, evidence: ["ci"] };
const pick = <T>(...values: T[]) => fc.constantFrom(...values);
/** Mostly no flag, sometimes one of the choices. */
const seldom = (...choices: (readonly string[])[]): fc.Arbitrary<readonly string[]> =>
  fc.oneof(
    { weight: 30, arbitrary: fc.constant([]) },
    { weight: choices.length * 2, arbitrary: fc.constantFrom(...choices) },
  );
// A same-model review: Python refuses it from the harness's own thread, which the port does not read.
const SAME_MODEL = [
  "--reviewer",
  "anthropic:claude-opus-5-5@high",
  "--implementer",
  "claude-opus-5-5",
];
const CROSS = ["--reviewer", "openai:gpt-6-3-astra@high", "--implementer", "claude-opus-5-5"];
const SAME_FAMILY = [
  "--reviewer",
  "anthropic:claude-sonnet-5-5@high",
  "--implementer",
  "claude-opus-5-5",
];
const DEFERRED = [
  [...SAME_MODEL, "--head", B],
  ["--cap"],
  ["--brief"],
  ["--land", "--adapter", "./a"],
  ["--selection", "sel"],
  // Python adds the counts exactly; their JS sum rounds past 2**53 (#1632 r1 F2).
  [
    "--result",
    "findings",
    "--finding-class",
    "follow-up=2",
    "--finding-class",
    "accepted-risk=9007199254740991",
  ],
  ["--text-only", "--delta-from", C],
  report("clean.md"),
];
const roundArgv = fc.record({
  harness: seldom(["--harness", "codex"]),
  ref: pick(["--ref", "PR-1"], ["--ref", URL], ["--ref", "o/r#7"]),
  run: fc.oneof(
    { weight: 20, arbitrary: fc.constant(["--run-id", "r1"]) },
    { weight: 1, arbitrary: pick(["--run-id", "bad id"], []) },
  ),
  role: fc.oneof(
    { weight: 8, arbitrary: fc.constant(["--self"]) },
    {
      weight: 12,
      arbitrary: pick(
        [],
        ["--result", "clean"],
        ["--result", "findings", "--finding-class", "security=2"],
        ["--result", "findings", "--finding-class", "other", "--finding-class", "security"],
        ["--finding-class", "follow-up"],
        ["--finding-class", "nope"],
        ["--result", "clean", "--finding-class", "accepted-risk=1"],
        report("bad.md"),
        report("missing.md"),
        report("blocking.md"),
        report("advisory.md"),
        report("absent.md"),
        report("dir.md"),
        [...report("clean.md"), "--result", "clean"],
      ),
    },
  ),
  extra: seldom(
    ["--resolves", "r0", "--resolves", "r0", "--resolves", "r9"],
    ["--evidence", "ci"],
    ["--dirty"],
    ["--delta-from", C],
    ["--rebase-from", A],
    ["--merge-from", A, "--rebase-from", B],
    ["--merge-from", A],
    ["--merge-from", A, "--delta-from", C],
    ["--adjudicate"],
    ["--forge-state", "s.json"],
  ),
  range: seldom(
    ["--base", A, "--head", B],
    ["--base", A, "--head", B, "--evidence", "ci", "--dirty"],
    ["--base", "abc", "--head", B],
    ["--base", A, "--head", B, "--rebase-from", C],
  ),
  identity: seldom(
    ["--head", B],
    ["--reviewer", "p:m@high"],
    ["--report", URL],
    [...CROSS, "--head", B, "--report", URL],
    CROSS,
    SAME_FAMILY,
  ),
  deferred: fc.oneof(
    { weight: 500, arbitrary: fc.constant([]) },
    { weight: 1, arbitrary: fc.constantFrom(...DEFERRED) },
  ),
  repo: seldom(["--repo-name", "o-r"], ["--repo", "o/r"], ["--repo-name", " .. "]),
  repoDir: seldom(["--repo-dir", join(temp, "w")], ["--repo-dir", "~/w"], ["--repo-dir", "~/no"]),
  rest: seldom(["--assets", "a.yaml"], ["--ledger", join(temp, "l.jsonl")], ["--land"]),
});

const ASSETS = [
  "",
  "preferences:\n  escalation:\n    findings: 5\n",
  "preferences:\n  escalation:\n    findings: 0\n",
  'preferences:\n  escalation:\n    findings: "4"\n',
  "preferences:\n  escalation: {findings: 2, max: 1}\n",
  "preferences:\n  escalation:\n    findings: 2.5\n",
  "preferences:\n  escalation:\n    findings: true\n",
  "preferences:\n  orchestrator:\n    unflagged_findings: 2.0\n  escalation:\n    findings: 6\n",
  "preferences:\n  ledger:\n    repo_aliases:\n      old/r: o/r\n",
];
// Spellings TypeScript reads alike but Python does not: they defer before any write.
const RARE_ASSETS = [
  "preferences:\n  escalation:\n    findings: 5.0\n",
  "preferences:\n  escalation:\n    findings: \uff15\n",
  "preferences:\n  escalation:\n    findings: 99999999999999999999\n",
  "preferences:\n  escalation: {findings: 3.0}\n",
  // A comment between the key and the value (#1632 r1 F1).
  "preferences:\n  escalation: {findings: # comment\n    5.0}\n",
];
// `_review_options` always sets `allow_authorized_exception`: the verification hold reads it.
const options = (rounds: number, cap: string, post: string) => ({
  allow_authorized_exception: cap === "final-review",
  max_self_passes: 2,
  max_rounds: rounds,
  on_cap: cap,
  post_cap_fix_review: post,
});
const OPTIONS = [
  { checkout: options(3, "stop", "once"), target: options(5, "final-review", "never") },
  { checkout: options(3, "stop", "once"), target: options(5, "final-review", "once") },
].map((pair) => ({ ...pair, none: options(4, "redesign", "never") }));
const RETRIES = [
  [{ base: A, head: B }, ["r0"]],
  [{ base: A, head: B, scope: "range-diff", delta_from: C, old_base: A, old_head: C }, []],
  [{ base: A, head: B, scope: "range-diff", delta_from: null }, []],
  [{}, []],
] as const;
// Python reads `old_base` with a subscript: a range-diff row without it raises KeyError.
const KEY_ERROR = [{ scope: "range-diff", delta_from: C }, []] as const;
const turnArb = fc.record({
  n: fc.integer({ min: 1, max: 4 }),
  raise: fc.oneof(
    { weight: 30, arbitrary: fc.constant(null) },
    {
      weight: 2,
      arbitrary: pick("invalid", "os", "append", "unicode", "value", "malformed", "skill", "type"),
    },
  ),
  message: pick("pass a new reviewer turn ID", "repair malformed review ledger row in l line 2"),
  mutate: pick({}, { checkout_head: B }, { checkout_head: A, scope: "range-diff" }),
  extra: fc.oneof(
    {
      weight: 60,
      arbitrary: pick(
        {},
        { result: "clean" },
        { implementer: "m", n: 2 },
        { base: A, head: B },
        { scope: "range-diff", delta_from: C },
      ),
    },
    { weight: 4, arbitrary: fc.constant({ candidate_sha256: "f".repeat(64) }) },
    {
      weight: 1,
      arbitrary: pick({ unexecuted: ["lint"] }, { ...CANDIDATE.extra, unexecuted: ["lint"] }),
    },
  ),
  ci: pick([[], [], []], [["ci: red"], ["lint"], ["fix lint"]]),
  snapshot: pick(null, [[{ run_id: "r0" }], {}, {}]),
  total: pick(0, 3),
  rung: pick(null, "p:m@high"),
  written: fc.boolean(),
  fix_round: fc.boolean(),
  retries: fc.oneof(
    { weight: 30, arbitrary: fc.subarray([...RETRIES], { maxLength: 2 }) },
    { weight: 1, arbitrary: fc.constant([KEY_ERROR]) },
  ),
});
const rare = <T, U>(common: T, ...others: U[]) =>
  fc.oneof(
    { weight: 20, arbitrary: fc.constant(common) },
    { weight: 1, arbitrary: pick(...others) },
  );
const stateArb = fc.record({
  warning: rare(null, "policy\nmoved"),
  compat: rare(null, "", "skill 2.0 required"),
  assets: fc.oneof(
    { weight: 150, arbitrary: fc.constantFrom(...ASSETS) },
    { weight: 1, arbitrary: fc.constantFrom(...RARE_ASSETS) },
  ),
  assets_error: rare(false, true),
  target: pick(
    null,
    { skill: null, reviewable: true, policy: { name: "target" } },
    { skill: null, reviewable: false, policy: { name: "target" } },
    { skill: "skill 1.2 needs 1.3", reviewable: true, policy: {} },
  ),
  repo: rare("o-r", null, ""),
  checkout_repo: pick("o-r", "x-y", null),
  admission: rare(null, "held: identity"),
  project_error: rare(null, "Review-options.max_rounds: expected an integer"),
  options: fc.constantFrom(...OPTIONS),
  checkout_ref: pick(null, "https:-github.com-o-r-pull-7"),
  range: pick(null, RANGE),
  turn: turnArb,
  rc: pick(0, 2),
});
const homeArb = pick(temp, temp + "/");

const flatten = (parts: Readonly<Record<string, readonly string[]>>) => {
  const { harness = [], ...rest } = parts;
  return [...harness, "review-round", ...Object.values(rest).flat()];
};

/** The namespace argparse builds for each argv, or null where it refuses the argv. */
function parsed(argvs: readonly (readonly string[])[]): (Row | null)[] {
  const answers = python(
    body,
    argvs.map((argv): Op => ["parse", argv]),
  );
  const namespaces = answers.map((answer) => (answer as unknown[])[1] as Row | null);
  const kept = namespaces.filter((ns) => ns !== null).length;
  assert.ok(kept > argvs.length * 0.9, `${kept} of ${argvs.length} parsed`);
  return namespaces;
}

const TURN: Turn = {
  n: 1,
  raise: null,
  message: "pass a new reviewer turn ID",
  mutate: {},
  extra: {},
  ci: [[], [], []],
  snapshot: null,
  total: 0,
  rung: null,
  written: true,
  fix_round: false,
  retries: [],
};
const STATE: Omit<State, "turn"> = {
  warning: null,
  compat: null,
  assets: "",
  assets_error: false,
  target: null,
  repo: "o-r",
  checkout_repo: "o-r",
  admission: null,
  project_error: null,
  checkout_ref: null,
  rc: 0,
  options: OPTIONS[0] as State["options"],
};
const fixedState = (patch: Partial<State> = {}, turn: Partial<Turn> = {}): State => ({
  ...STATE,
  ...patch,
  turn: { ...TURN, ...turn },
});
const SELF = ["review-round", "--ref", "PR-1", "--self", "--run-id", "r1"];
const REVIEW = ["review-round", "--ref", "PR-1", "--run-id", "r1", "--result", "clean"];
const FRESH = { target: { skill: null, reviewable: true, policy: { name: "target" } } };
const SKILL = { target: { skill: "skill 1.2 needs 1.3", reviewable: true, policy: {} } };
// A known target tip: Python's `promote` may raise a ranged row's risk by its High risk rules.
const TIPPED = { target: { ...FRESH.target, tip: C }, range: RANGE };
// Python answers these before any deferred rule: TypeScript answers them too, so the comparison
// checks them rather than counting a defer.
const ANSWERED: readonly (readonly [readonly string[], State])[] = [
  [[...REVIEW, "--base", A, "--head", B], fixedState(SKILL)],
  [[...REVIEW, "--brief"], fixedState(SKILL)],
  [[...REVIEW, "--base", A, "--head", B, "--merge-from", A, "--rebase-from", B], fixedState()],
];
// Spellings and states the samples reach rarely.
const EDGES: readonly (readonly [readonly string[], State])[] = [
  [SELF, fixedState({}, CANDIDATE)],
  [REVIEW, fixedState({}, CANDIDATE)],
  [REVIEW, fixedState({ compat: "skill 2.0 required", warning: "drift" })],
  [[...REVIEW, "--base", A, "--head", B], fixedState(FRESH)],
  [
    [...REVIEW, "--base", A, "--head", B, "--evidence", "ci"],
    fixedState({ ...FRESH, range: RANGE }),
  ],
  [[...REVIEW, "--base", A, "--head", B], fixedState({ ...TIPPED, range: {} })],
  // The range's head replaces the identity's in place.
  [[...REVIEW, ...SAME_FAMILY, "--base", A, "--head", B], fixedState({ ...FRESH, range: RANGE })],
  // An empty --base is still given: Python reads the range whenever `a.base is not None`.
  [[...REVIEW, "--base", "", "--head", B], fixedState({ ...FRESH, range: RANGE })],
  [[...REVIEW, "--repo-name", "o-r"], fixedState({ checkout_repo: "o-r" })],
  [[...REVIEW.slice(0, 5), ...report("advisory.md")], fixedState()],
  // Lines printed before a defer: the compatibility warning, then the report's advisory.
  [[...REVIEW, "--selection", "sel"], fixedState({ warning: "drift" })],
  [[...REVIEW.slice(0, 5), ...report("advised.md"), "--land", "--adapter", "./a"], fixedState()],
  [[...REVIEW.slice(0, 5), ...report("blocking.md"), "--resolves", "r0"], fixedState()],
  [REVIEW, fixedState({}, { raise: "skill", message: "skill 1.2 needs 1.3" })],
  [REVIEW, fixedState({}, { raise: "type" })],
  [SELF, fixedState({ assets: "preferences:\n  escalation:\n    findings: 7\n" })],
  [["review-round", "--ref", URL, "--run-id", "r1"], fixedState({}, { retries: [...RETRIES] })],
  [[...REVIEW.slice(0, 5), "--text-only", "--delta-from", C], fixedState()],
  [[...REVIEW.slice(0, 5), "--text-only", "--delta-from", C], fixedState(FRESH)],
  [[...REVIEW, "--cap", "--base", A, "--head", B], fixedState(SKILL)],
  [[...REVIEW, "--merge-from", A, "--delta-from", C], fixedState()],
  [REVIEW, fixedState({}, { written: false, extra: { ...CANDIDATE.extra, unexecuted: ["lint"] } })],
  [REVIEW, fixedState({}, { extra: { scope: "range-diff", delta_from: C } })],
  ...ANSWERED,
];

/**
 * A flag TypeScript defers before the turn never meets the stubbed turn's KeyError: Python raises it
 * inside `_record_review`, after the point where TypeScript hands the command back.
 */
function withoutKeyError<T extends { readonly turn: object }>(
  argv: { readonly deferred: readonly string[] },
  state: T,
): T {
  if (argv.deferred.length === 0) return state;
  return { ...state, turn: { ...state.turn, retries: [] } };
}

void test("review-round from the compatibility hold to the report matches the Python oracle", () => {
  const rounds = [
    ...EDGES.map(([argv, state]) => [argv, state, temp] as const),
    ...sample(fc.tuple(roundArgv, stateArb, homeArb), 2400, 617_62).map(
      ([argv, state, home]) => [flatten(argv), withoutKeyError(argv, state), home] as const,
    ),
  ];
  const namespaces = parsed(rounds.map(([argv]) => argv));
  const ops = namespaces.flatMap((ns, at): Op[] =>
    ns === null ? [] : [["round", ns, rounds[at]?.[1], rounds[at]?.[2]]],
  );
  const policies = namespaces.flatMap((ns, at): Op[] =>
    ns === null || (at >= EDGES.length && at % 4 !== 0) ? [] : [["policy", ns, rounds[at]?.[1]]],
  );
  compare([...ops, ...policies], { round, policy }, body, [
    "hold review-round; skill 2.0 required",
    "warning: drift",
    "candidate already recorded for this reviewer run",
    "restore ledger access before recording the review round",
    "repair malformed review ledger row in l line 2",
    "pass a new reviewer turn ID",
    "hold review-round; skill 1.2 needs 1.3",
    '["crash","TypeError"]',
    '["crash","KeyError"]',
    "use --merge-from without --rebase-from or --delta-from",
    "pass --base SHA and --head SHA for range evidence",
    "Corrected headers (example counts; use actual counts):",
    "omit --resolves while blocking findings remain",
    "advisory: severity counts are not added to classes",
    "use --from-report or --result and --finding-class",
    "pass --finding-class CLASS or CLASS=COUNT",
    "Review-options.max_rounds: expected an integer",
    '["checkoutRepo","/default"]',
    '"projectOptions","/default",false',
    '["projectOptions","/root",true]',
    '["reviewOptions",{"name":"target"}]',
    '"reviewOptions",{}]',
    '"max_rounds":3,"on_cap":"stop","post_cap_fix_review":"never"}',
    '"max_rounds":5,"on_cap":"final-review","post_cap_fix_review":"once"}',
    '"record","/assets.yaml.jsonl",{"repo":"o-r","ref":"PR-1","run_id":"r1","event":"self-review","role":"implementer"}',
    '"event":"review-round","role":"reviewer","result":"findings","finding_classes":{"security":2}',
    '"resolves":["r0","r9"]',
    `["fixCommand","/default","o-r","PR-1","${A}","${B}","${C}",["${A}","${C}"],[]]`,
    `["fixCommand","/default","o-r","PR-1","${A}",null,"${B}",null,[]]`,
    '["fixCommand","/default","o-r","https:-github.com-o-r-pull-7",null,null,null,null,[]]',
    '"finish","/assets.yaml.jsonl","/default","o-r"',
    ',7,"o-r","2026-12-22T09:30:15+00:00",[',
    ',5,"o-r","2026-12-22T09:30:15+00:00",[',
    ',3,"o-r","2026-12-22T09:30:15+00:00",[',
    '"2026-12-22T09:30:15+00:00",["preferences"]]',
    `"checkout_head":"${B}"}`,
    '["reviewedRange","/default"]',
    `"role":"reviewer","base":"${A}","head":"${B}","dirty":false,"evidence":["ci"],"result":"clean"`,
    "--head missing: pass --head with the full reviewed commit SHA and rerun review-round",
    "--reviewer missing: pass --reviewer P:M@E from the dispatch receipt and rerun review-round",
    `"role":"reviewer","head":"${B}","provider":"openai","model":"gpt-6-3-astra","effort":"high",` +
      '"implementer":"claude-opus-5-5","family":"openai","author_family":"anthropic",' +
      `"relation":"cross-family","report":"${URL}"`,
    `"relation":"same-family","base":"${A}","dirty":false`,
    '["assets","/assets.yaml"],["record"',
  ]);
});

// The ports in Python's order after the row is written run no deferred rule: a defer there would
// hand the command back to Python with the row already in the ledger. Python's rerun prints the
// whole command and reads its arguments as given, so a deferred round prints and changes nothing.
void test("a deferred review-round never reaches the write, prints nothing and keeps its arguments", () => {
  const cases: (readonly [readonly string[], State])[] = [
    ...DEFERRED.map((flags) => [[...REVIEW.slice(0, 5), ...flags], fixedState(FRESH)] as const),
    [[...REVIEW, "--base", A, "--head", B], fixedState(TIPPED)],
    ...RARE_ASSETS.map((assets) => [SELF, fixedState({ assets })] as const),
    // The compatibility warning prints before each of them.
    ...DEFERRED.map(
      (flags) =>
        [[...REVIEW.slice(0, 5), ...flags], fixedState({ ...FRESH, warning: "drift" })] as const,
    ),
    // The report's advisory prints before a same-model identity and `--land`.
    ...[
      [...SAME_MODEL, "--head", B],
      ["--land", "--adapter", "./a"],
    ].map(
      (flags) =>
        [[...REVIEW.slice(0, 5), ...report("advised.md"), ...flags], fixedState(FRESH)] as const,
    ),
  ];
  const namespaces = parsed(cases.map(([argv]) => argv));
  for (const [at, ns] of namespaces.entries()) {
    const [calls, out]: [unknown[][], string[]] = [[], []];
    const state = cases[at]?.[1] ?? fixedState();
    const a = ns ?? {};
    const given = structuredClone(a);
    const label = JSON.stringify(cases[at]?.[0]);
    assert.throws(() => runReviewRound(a, roundPorts(a, state, temp, out, calls)), Defer, label);
    assert.ok(!calls.some(([name]) => name === "record"), label);
    assert.deepEqual([out, a], [[], given], label);
  }
});

void test("the rounds Python answers before a deferred rule stay in TypeScript", () => {
  const namespaces = parsed(ANSWERED.map(([argv]) => argv));
  for (const [at, ns] of namespaces.entries()) {
    const state = ANSWERED[at]?.[1] ?? fixedState();
    const run = () => runReviewRound(ns ?? {}, roundPorts(ns ?? {}, state, temp, [], []));
    assert.doesNotThrow(run, JSON.stringify(ANSWERED[at]?.[0]));
  }
});

// Spellings of `escalation.findings`, each read by Python's real assets reader (#1632 r1 F1). The
// value is Python's threshold, or a defer where TypeScript cannot prove the scalar was an int: Python
// reads a decimal as a float, the assets parser reads `5.0` as 5.
const flow = (value: string) => `preferences:\n  escalation: ${value}\n`;
const block = (value: string) => `preferences:\n  escalation:\n    findings: ${value}\n`;
const SPELLINGS: readonly (readonly [string, "python" | "defer"])[] = [
  [block("5 # five"), "python"],
  [flow("{findings: 5.0 # c\n  }"), "python"],
  [flow("[findings: 5.0]"), "python"],
  [block("&a 5.0"), "python"],
  [block("!!float 5"), "python"],
  [block('"5.0"'), "python"],
  [block("5e0"), "python"],
  [block("0x5"), "python"],
  [block("+5"), "python"],
  [block("|\n      5"), "python"],
  [block("\n      5.0"), "python"],
  [block("-5.0"), "python"],
  ["preferences:\n  # findings: 5.0\n  escalation:\n    findings: 4\n", "python"],
  ["preferences:\n  orchestrator:\n    unflagged_findings: 2.0\n" + block("6").slice(13), "python"],
  [flow("{findings: # comment\n    5.0}"), "defer"],
  [flow("{findings:\n    # comment\n    5.0}"), "defer"],
  [flow("{findings # comment\n    : 5.0}"), "defer"],
  [flow("{ # comment\n    findings: 5.0}"), "defer"],
  [flow("{max: 1,\n    findings:\n      5.0}"), "defer"],
  [flow('{"findings" : 5.0}'), "defer"],
  [flow("&e {findings: 5.0}"), "defer"],
  [flow("{? findings: 5.0}"), "defer"],
  ["preferences:\n  escalation:\n    # note\n    findings: 5.0 # five\n", "defer"],
  [block("05.00"), "defer"],
  [block("4.99999999999999999"), "defer"],
  [block("5.0").replaceAll("\n", "\r\n"), "defer"],
  // Closed world: an int defers while the text spells its value as a decimal anywhere.
  [block("5\n    max: 5.0"), "defer"],
  [block("6 # was 6.0"), "defer"],
];

void test("the escalation threshold is Python's, or defers where the int is not proven", () => {
  const answers = python(
    body,
    SPELLINGS.map(([text]): Op => ["threshold", text]),
  );
  for (const [at, [text, expected]] of SPELLINGS.entries()) {
    const load = parseAssets(text, "a.yaml");
    const run = () => escalationThreshold({ map: load.ok ? load.assets : new Map(), text });
    if (expected === "defer") assert.throws(run, Defer, JSON.stringify(text));
    else assert.equal(run(), (answers[at] as unknown[])[1], JSON.stringify(text));
  }
});
