// Shared harness for the round report differential tests: the Python oracle body around the real
// _report_review_round, a port that logs what the Python fakes log, and the corpus generators.
import fc from "fast-check";

import { cleanRef } from "../../projection/clean-ref.ts";
import { reportReviewRound } from "./entry.ts";
import type { ReviewOptions, RoundPort, Row } from "./entry.ts";
import { A, B, C, D, json, mostly } from "./turn-harness.process.test.ts";

export const body = String.raw`
import contextlib, io
reporting = mod("orch_review_identity_reporting")
router = mod("orch_identity_shadow_router")
events = []

class Tee(io.TextIOBase):
    buf = ""
    def write(self, text):
        self.buf += text
        while "\n" in self.buf:
            line, self.buf = self.buf.split("\n", 1)
            events.append(["print", line])
        return len(text)

class Gate:
    def __init__(self, assets):
        self.assets, self.inputs = assets, None
    def hold(self, reason, action=None, **kwargs):
        events.append(["hold", reason, copy.deepcopy(self.inputs)])
        if action is not None:
            core._action(action)
        return 3
    def passed(self, *, manual=None):
        events.append(["passed", manual, copy.deepcopy(self.inputs)])

def observe_decision(core, reader, *, active_allow, **kwargs):
    events.append(["observe", reader, active_allow])

router.observe_decision = observe_decision

def fix_retry(row, runs, fix=False):
    events.append(["retry", copy.deepcopy(row), list(runs), fix])
    return "<retry>"

def args(spec):
    events.clear()
    ci = spec["ci"]
    return types.SimpleNamespace(**spec["a"]), Gate(spec["assets"]), (ci["lines"], ci["failed"], ci["fixes"])

def report_round(spec):
    a, gate, ci = args(spec)
    advise = rounds._counterexample_advisory if spec["fix_round"] else (lambda decision: None)
    with contextlib.redirect_stdout(Tee()):
        rc = reporting._report_review_round(core, a, spec["self_limit"], spec["ref"], spec["n"], spec["recorded"],
                                            spec["options"], gate, spec["row"], spec["total"], spec["rung"],
                                            spec["threshold"], fix_retry, ci, advise)
    return [rc, list(events)]

OPS = {"round": report_round}
`;

/** A JSON object as the assets parser's YAML map. */
function yamlMap(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(yamlMap);
  if (typeof value !== "object" || value === null) return value;
  return new Map(Object.entries(value).map(([key, item]) => [key, yamlMap(item)]));
}

/** A port that logs each call as the oracle's fakes do. */
export function port(events: unknown[][]): RoundPort {
  return {
    print: (line) => events.push(["print", line]),
    hold: (reason, inputs) => events.push(["hold", reason, json(inputs)]),
    passed: (inputs, manual) => events.push(["passed", manual ?? null, json(inputs)]),
    fixRetry: (row) => (events.push(["retry", json(row), [], true]), "<retry>"),
    observe: (allow) => events.push(["observe", "review_reporting", allow]),
  };
}

/** The report input a corpus spec describes. */
export function roundInput(raw: unknown): Parameters<typeof reportReviewRound>[0] {
  const spec = json(raw) as Record<string, unknown>;
  const ci = spec.ci as Record<string, string[]>;
  return {
    a: spec.a as Row,
    selfLimit: spec.self_limit as number,
    ref: spec.ref as string,
    n: spec.n as number,
    recorded: spec.recorded as Row,
    options: spec.options as Row & ReviewOptions,
    row: spec.row as Row,
    total: spec.total as number,
    rung: (spec.rung as string | null) ?? undefined,
    threshold: spec.threshold as number,
    ci: { lines: ci.lines ?? [], failed: ci.failed ?? [], fixes: ci.fixes ?? [] },
    counterexample: spec.fix_round as boolean,
    assets: yamlMap(spec.assets) as Map<string, never>,
  };
}

/** The port's answers, shaped as the oracle's. */
export const local: Record<string, (...args: unknown[]) => unknown> = {
  round(raw) {
    const events: unknown[][] = [];
    return [reportReviewRound(roundInput(raw), port(events)), events];
  },
};

// The corpus. URL is a forge `--ref` whose ledger key is KEY (the shared orchCommand restores it).
const URL = "https://github.com/o/x/pull/5";
const KEY = cleanRef(URL) ?? "";
const optional = { requiredKeys: [] as never[] };
const argsArb = fc
  .tuple(
    fc.record({
      self_review: mostly<unknown>(false, true, 1, ""),
      run_id: mostly<unknown>("r1", "r2", null, "r%31"),
      repo_dir: fc.constantFrom<unknown>("/w/repo", "/w/repo", null, "", "w dir"),
      repo: fc.constantFrom<unknown>(null, null, "x", "o/x"),
    }),
    fc.record(
      {
        review_discovery: fc.constantFrom<unknown>("p:m", "", 5),
        available: fc.constantFrom<unknown>("p:m,q:n", null),
        forge_state: fc.constantFrom<unknown>("state.json", "it's state.json", null),
        current_harness: fc.constantFrom("codex", ""),
        assets: fc.constant("/cfg/assets.yaml"),
        ledger: fc.constant("/cfg/ledger.jsonl"),
        _repo_spelling: fc.constant("O/X"),
      },
      optional,
    ),
  )
  .map(([required, extra]) => ({ ...required, ...extra }));
const classesArb = fc.constantFrom<unknown>(
  undefined,
  undefined,
  null,
  null,
  {},
  {},
  { "follow-up": 1 },
  { "follow-up": 2, "accepted-risk": 1 },
  { "accepted-risk": 2 },
  { security: 1 },
  { "regression-vs-base": 2, "follow-up": 1 },
  { other: 1 },
  { hang: 1 },
  ["follow-up"],
);
const recordedArb = fc.record(
  {
    run_id: mostly<unknown>("r1", "r2", "r%31", null, "bad id"),
    repo: mostly<unknown>("x", "o/x"),
    ref: fc.constantFrom("main", KEY),
    base: mostly<unknown>(A, null, ""),
    head: mostly<unknown>(B, C),
    dirty: fc.constantFrom<unknown>(false, false, false, true, null),
    candidate_sha256: fc.constantFrom<unknown>(undefined, undefined, undefined, "e".repeat(64)),
    delta_from: fc.constantFrom<unknown>(undefined, undefined, C, ""),
    scope: fc.constantFrom<unknown>(
      undefined,
      undefined,
      "range-diff",
      "merge-resolution",
      "delta",
    ),
    old_base: fc.constant(C),
    old_head: fc.constant(D),
    result: fc.constantFrom("clean", "clean", "findings", "findings", "regression", "design-gap"),
    finding_classes: classesArb,
    family: fc.constantFrom<unknown>(undefined, "anthropic", "openai"),
    author_family: fc.constantFrom<unknown>("anthropic", "openai"),
    model: fc.constantFrom<unknown>("m1", "m2", undefined),
    implementer: fc.constantFrom<unknown>("m1", "m2"),
    resolves: fc.constantFrom<unknown>(undefined, undefined, ["r0"], ["r0", "r9"], "ab", [1]),
    cap_decision: fc.constantFrom<unknown>(
      ...Array.from({ length: 8 }, () => undefined),
      "land",
      "close-and-redesign",
      "ask",
      "final-review",
    ),
    carb_decision: fc.constantFrom<unknown>(undefined, undefined, undefined, "redesign-required"),
    full_rebase: fc.constantFrom<unknown>(undefined, true),
    red_ci: fc.constantFrom<unknown>(undefined, true),
    report: fc.constantFrom<unknown>(undefined, "https://example.com/r1", "x".repeat(210)),
    evidence: fc.constantFrom<unknown>(undefined, ["pnpm test"], "ab"),
    patch_id: fc.constantFrom<unknown>(undefined, "p1", "p2"),
    charge_v1: fc.constantFrom<unknown>(undefined, 1, 0),
    _cap_round: fc.constantFrom<unknown>(undefined, undefined, undefined, 9),
  },
  {
    requiredKeys: [
      "repo",
      "ref",
      "head",
      "result",
      "author_family",
      "implementer",
      "old_base",
      "old_head",
    ],
  },
);
const optionsArb = fc.record(
  {
    max_rounds: mostly(3, 1, 2, 4),
    stop_on_regression: fc.boolean(),
    after_cap_blocking: mostly<unknown>([], ["follow-up"]),
    after_cap_nonblocking: mostly<unknown>(
      ["follow-up", "accepted-risk"],
      ["follow-up"],
      "accepted-risk",
    ),
    block_followups_before_cap: fc.constantFrom<unknown>(undefined, false, true),
    on_cap: mostly("final-review", "ask"),
    followup_target: fc.constantFrom<unknown>(undefined, undefined, "#861", ""),
    round_counting: mostly("patch", "review"),
  },
  {
    requiredKeys: [
      "max_rounds",
      "stop_on_regression",
      "after_cap_blocking",
      "after_cap_nonblocking",
      "on_cap",
    ],
  },
);
const preferencesArb = fc
  .tuple(
    fc.record(
      {
        warn_red_ci_on_clean: fc.constantFrom<unknown>(true, false, null),
        counterexample_advisory: fc.constantFrom<unknown>("warn", "off", null),
      },
      optional,
    ),
    fc.integer({ min: 1, max: 5 }),
  )
  .map(([review, findings]) => ({ preferences: { review, escalation: { findings } } }));
export const specArb = fc
  .record({
    a: argsArb,
    self_limit: fc.integer({ min: 1, max: 3 }),
    ref: fc.constantFrom("main", "feat/x", "it's", KEY),
    url: fc.boolean(),
    run: mostly(true, false),
    n: fc.integer({ min: 1, max: 4 }),
    recorded: recordedArb,
    options: optionsArb,
    row: fc.constantFrom<Row>({ run_id: "r1" }, {}),
    total: fc.integer({ min: 0, max: 5 }),
    rung: fc.constantFrom<unknown>("<provider:model@effort>", "p:m1@high", "p:m it's@high", null),
    threshold: fc.integer({ min: 1, max: 5 }),
    ci: fc.record({
      lines: mostly<string[]>([], ["checks: lint failed"]),
      failed: fc.constantFrom<string[]>([], [], ["lint"], ["lint", "test"]),
      fixes: fc.constantFrom<string[]>([], [], ["fix lint first"]),
    }),
    fix_round: fc.boolean(),
    assets: preferencesArb,
  })
  .map(({ url, run, recorded, ...spec }) => {
    const { run_id: _, ...unnamed } = recorded;
    const named = { ...spec, recorded: run ? recorded : unnamed };
    return url && spec.ref === KEY ? { ...named, a: { ...spec.a, ref: URL } } : named;
  });
