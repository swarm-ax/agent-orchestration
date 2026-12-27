// `fold_cap` against orch_gate_rule_budget.py: each transition by hand, then seeded histories.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { foldCap, transitionCap } from "./entry-l4b.ts";
import type {
  CapAction,
  CapBinding,
  CapEvent,
  CapEvidence,
  CapFacts,
  CapIntent,
  CapObservation,
  CapReservation,
} from "./entry-l4b.ts";
import { attempt, oracle, pick, random, scratch } from "./version-fixture.process.test.ts";

const EVENTS: readonly CapEvent[] = [
  "INSPECT",
  "RESERVE_CURRENT",
  "RESERVE_NEW",
  "BIND",
  "REPLAY_BINDING",
  "RECORD",
  "REPLAY_VERDICT",
];
const range = (name: string) => ({ base: `base-${name}`, head: `head-${name}` });
const witness = { run: "ordinary", coordinates: range("0"), patch: "p", target: "main" };
type Witness = typeof witness;
const reserve = (
  name: string,
  candidate: "ORIGINAL" | "FIX" = "FIX",
  cycle = "cycle",
): CapReservation => ({ tag: "reservation", cycle, coordinates: range(name), candidate });
const bind = (reservation: CapReservation, selection: string, worker: string): CapBinding => ({
  tag: "binding",
  reservation,
  selection,
  worker,
});
const intent = (event: CapEvent, evidence: CapObservation | null = null): CapIntent => ({
  tag: "intent",
  event,
  evidence,
});
const row = (position: number, action: CapAction, receipt = `row-${position}`): CapEvidence => ({
  position,
  receipt,
  action,
});
const rows = (...actions: CapAction[]) => actions.map((action, i) => row(i + 1, action));
const close = { tag: "close" } as const;

const ORIGINAL = reserve("0", "ORIGINAL");
const FIX = reserve("1");
const REBASE = reserve("2");
const FIRST = bind(ORIGINAL, "s0", "w0");
const BOUND = bind(FIX, "s1", "w1");
const verdict = (binding: CapBinding, clean = true, receipt = "report") =>
  ({ tag: "verdict", binding, receipt, clean }) as const;
const TO_FIX = rows(intent("RESERVE_NEW", FIX));
const TO_BOUND = [...TO_FIX, row(2, intent("BIND", BOUND))];
const TO_LAND = [...TO_BOUND, row(3, intent("RECORD", verdict(BOUND)))];

const PYTHON = `
c = load("orch_gate_rule_budget").c
rule = load("orch_gate_rule_budget")
def rng(v): return c.CapRange(v["base"], v["head"])
def make(v):
    if v is None: return None
    if v["tag"] == "reservation": return c.CapReservation(v["cycle"], rng(v["coordinates"]), c.CapCandidate[v["candidate"]])
    if v["tag"] == "binding": return c.CapBinding(make(v["reservation"]), v["selection"], v["worker"])
    if v["tag"] == "verdict": return c.CapVerdict(make(v["binding"]), v["receipt"], v["clean"])
    if v["tag"] == "close": return c.CapClose()
    return c.CapIntent(c.CapEvent[v["event"]], make(v["evidence"]))
def fold(case):
    w = case["witness"]
    facts = rule.fold_cap(c.CapSpendWitness(w["run"], rng(w["coordinates"]), w["patch"], w["target"]),
                          tuple(c.CapEvidence(r["position"], r["receipt"], make(r["action"])) for r in case["history"]))
    if case.get("last") is None: return facts
    assert isinstance(facts, c.CapFacts)
    facts = rule.transition_cap(facts, make(case["last"]))
    return rule.transition_cap(facts, make(case["after"])) if case.get("after") else facts
out = [attempt(lambda: fold(case)) for case in data]
`;
type Case = {
  witness: Witness;
  history: readonly CapEvidence[];
  last?: CapIntent;
  after?: CapIntent;
};
function fold({ witness: spent, history, last, after }: Case) {
  const result = foldCap(spent, history);
  if (last === undefined) return result;
  assert.equal(result.tag, "facts");
  const next = transitionCap(result, last);
  return after && next.tag === "facts" ? transitionCap(next, after) : next;
}
type Shown = { phase?: string; closed?: boolean; reason?: string; raises?: string };
function compare(t: TestContext, cases: readonly Case[]): Shown[] {
  const expected = oracle(PYTHON, cases, scratch(t).env) as Shown[];
  assert.equal(expected.length, cases.length);
  for (const [i, item] of cases.entries())
    assert.deepEqual(
      attempt(() => fold(item)),
      expected[i],
      JSON.stringify(item),
    );
  return expected;
}

const named: Record<string, [readonly CapEvidence[], string]> = {
  "no reservation": [[], "SPENT"],
  "final-review reserves the original range": [rows(intent("RESERVE_NEW", ORIGINAL)), "RESERVED"],
  "one correction is reserved": [TO_FIX, "RESERVED"],
  "a reviewer is bound": [TO_BOUND, "BOUND"],
  "a clean verdict lands": [TO_LAND, "RECORDED"],
  "a blocking verdict is recorded": [
    [...TO_BOUND, row(3, intent("RECORD", verdict(BOUND, false)))],
    "RECORDED",
  ],
  "close-and-redesign without a review": [rows(close), "closed"],
  "close-and-redesign after the verdict": [[...TO_LAND, row(4, close)], "closed"],
  "close-and-redesign twice": [rows(close, close), "closed"],
  "an event after close-and-redesign": [rows(close, intent("INSPECT")), "CLOSED"],
  "one correction after the original": [
    rows(intent("RESERVE_NEW", ORIGINAL), intent("BIND", FIRST), intent("RESERVE_NEW", FIX)),
    "RESERVED",
  ],
  "the original cannot return after a correction": [
    [...TO_FIX, row(2, intent("RESERVE_NEW", ORIGINAL))],
    "ILLEGAL_TRANSITION",
  ],
  "a re-pinned range keeps the first correction": [
    [...TO_BOUND, row(3, intent("RESERVE_NEW", REBASE))],
    "RESERVED",
  ],
  "a return to a re-pinned range restores its binding": [
    [...TO_BOUND, ...[REBASE, FIX].map((r, i) => row(i + 3, intent("RESERVE_NEW", r)))],
    "BOUND",
  ],
  "the same range cannot be reserved twice": [
    [...TO_FIX, row(2, intent("RESERVE_NEW", FIX))],
    "ILLEGAL_TRANSITION",
  ],
  "a re-pinned range cannot change cycle": [
    [...TO_FIX, row(2, intent("RESERVE_NEW", reserve("2", "FIX", "other")))],
    "ILLEGAL_TRANSITION",
  ],
  "a bound range cannot return as another candidate": [
    rows(
      intent("RESERVE_NEW", ORIGINAL),
      intent("BIND", FIRST),
      intent("RESERVE_NEW", REBASE),
      intent("RESERVE_NEW", reserve("0")),
    ),
    "ILLEGAL_TRANSITION",
  ],
  "a binding cannot name another range": [
    [...TO_FIX, row(2, intent("BIND", bind(REBASE, "s1", "w1")))],
    "ILLEGAL_TRANSITION",
  ],
  "the ordinary run cannot be the worker": [
    [...TO_FIX, row(2, intent("BIND", bind(FIX, "s1", "ordinary")))],
    "ILLEGAL_TRANSITION",
  ],
  "the ordinary run cannot be the selection": [
    [...TO_FIX, row(2, intent("BIND", bind(FIX, "ordinary", "w1")))],
    "ILLEGAL_TRANSITION",
  ],
  "a worker run cannot be reused": [
    [
      ...TO_BOUND,
      row(3, intent("RESERVE_NEW", REBASE)),
      row(4, intent("BIND", bind(REBASE, "s2", "w1"))),
    ],
    "ILLEGAL_TRANSITION",
  ],
  "a selection cannot be reused": [
    [
      ...TO_BOUND,
      row(3, intent("RESERVE_NEW", REBASE)),
      row(4, intent("BIND", bind(REBASE, "s1", "w2"))),
    ],
    "ILLEGAL_TRANSITION",
  ],
  "a second binding needs a replay": [
    [...TO_BOUND, row(3, intent("BIND", BOUND))],
    "ILLEGAL_TRANSITION",
  ],
  "a binding replay": [[...TO_BOUND, row(3, intent("REPLAY_BINDING", BOUND))], "BOUND"],
  "an amended binding replay": [
    [...TO_BOUND, row(3, intent("REPLAY_BINDING", bind(FIX, "s1", "w9")))],
    "ILLEGAL_TRANSITION",
  ],
  "a verdict for another binding": [
    [...TO_BOUND, row(3, intent("RECORD", verdict(FIRST)))],
    "ILLEGAL_TRANSITION",
  ],
  "a verdict replay": [[...TO_LAND, row(4, intent("REPLAY_VERDICT", verdict(BOUND)))], "RECORDED"],
  "an amended verdict": [
    [...TO_LAND, row(4, intent("REPLAY_VERDICT", verdict(BOUND, false)))],
    "ILLEGAL_TRANSITION",
  ],
  "a verdict replay under another run": [
    [...TO_LAND, row(4, intent("REPLAY_VERDICT", verdict(BOUND, true, "other")))],
    "ILLEGAL_TRANSITION",
  ],
  "rows out of order": [TO_LAND.toReversed(), "RECORDED"],
  "a repeated receipt": [
    [...TO_LAND, ...[8, 9].map((at) => row(at, intent("BIND", BOUND), "row-2"))],
    "RECORDED",
  ],
  "an amended receipt": [[...TO_FIX, row(2, close, "row-1")], "CONFLICTING_EVIDENCE"],
  "the same row twice": [[...TO_FIX, ...TO_FIX], "RESERVED"],
  "two actions at one position": [[...TO_FIX, row(1, close)], "CONFLICTING_EVIDENCE"],
  "two receipts at one position": [
    [...TO_FIX, row(1, intent("RESERVE_NEW", FIX), "other")],
    "CONFLICTING_EVIDENCE",
  ],
  "a conflict after a rejection stays hidden": [
    rows(intent("BIND", BOUND), close).concat(row(2, intent("INSPECT"))),
    "ILLEGAL_TRANSITION",
  ],
};
const summary = (shown: Shown | undefined) =>
  shown?.reason ?? (shown?.closed === true ? "closed" : shown?.phase);

void test("cap histories fold as in Python", (t) => {
  const entries = Object.entries(named);
  const shown = compare(
    t,
    entries.map(([, [history]]) => ({ witness, history })),
  );
  for (const [i, entry] of entries.entries()) {
    const [name, [, expected]] = entry;
    assert.equal(summary(shown[i]), expected, name);
  }
});

void test("every phase answers every event and evidence as Python", (t) => {
  const evidence = [null, ORIGINAL, FIX, REBASE, FIRST, BOUND, verdict(BOUND), verdict(FIRST)];
  const reached = [[], TO_FIX, TO_BOUND, TO_LAND];
  const cases = [...reached, ...reached.map((h) => [...h, row(9, close)])].flatMap((history) =>
    EVENTS.flatMap((event) =>
      evidence.map((item) => ({ witness, history, last: intent(event, item) })),
    ),
  );
  const shown = compare(t, cases);
  assert.equal(shown.length, 8 * EVENTS.length * evidence.length);
  const allowed = new Set(
    cases.flatMap((c, i) =>
      shown[i]?.reason === undefined ? [`${c.history.length} ${c.last.event}`] : [],
    ),
  );
  assert.equal(allowed.size, 13);
});

void test("a reserved range with a stored binding accepts only that binding", (t) => {
  const history = [...TO_BOUND, row(3, intent("RESERVE_NEW", REBASE))];
  const again = intent("RESERVE_NEW", FIX);
  const cases = [BOUND, bind(FIX, "s2", "w2"), bind(FIX, "s1", "w2")].map((evidence) => ({
    witness,
    history,
    last: again,
    after: intent("BIND", evidence),
  }));
  assert.deepEqual(compare(t, cases).map(summary), [
    "BOUND",
    "ILLEGAL_TRANSITION",
    "ILLEGAL_TRANSITION",
  ]);
});

void test("the phase and event matrix is the lifecycle contract", (t) => {
  const phases = [
    { phase: "SPENT", history: [] },
    { phase: "RESERVED", history: TO_FIX },
    { phase: "BOUND", history: TO_BOUND },
    { phase: "RECORDED", history: TO_LAND },
  ];
  const no = "ILLEGAL_TRANSITION";
  const table: [CapIntent, string[]][] = [
    [intent("INSPECT"), ["SPENT", "RESERVED", "BOUND", "RECORDED"]],
    [intent("RESERVE_CURRENT", FIX), [no, "RESERVED", "BOUND", no]],
    [intent("RESERVE_NEW", REBASE), ["RESERVED", "RESERVED", "RESERVED", no]],
    [intent("BIND", BOUND), [no, "BOUND", no, no]],
    [intent("REPLAY_BINDING", BOUND), [no, no, "BOUND", no]],
    [intent("RECORD", verdict(BOUND)), [no, no, "RECORDED", no]],
    [intent("REPLAY_VERDICT", verdict(BOUND)), [no, no, no, "RECORDED"]],
  ];
  assert.deepEqual(
    table.map(([{ event }]) => event),
    EVENTS,
  );
  for (const [last, expected] of table) {
    const cases = phases.map(({ history }) => ({ witness, history, last }));
    assert.deepEqual(compare(t, cases).map(summary), expected, last.event);
  }
});

void test("a verdict that is not a boolean defers where Python raises", (t) => {
  const clean = "true" as unknown as boolean;
  const item: Case = {
    witness,
    history: [...TO_BOUND, row(3, intent("RECORD", verdict(BOUND, clean)))],
  };
  const [python] = oracle(PYTHON, [item], scratch(t).env) as Shown[];
  assert.equal(python?.raises, "TypeError");
  assert.deepEqual(
    attempt(() => fold(item)),
    { defer: "non-boolean cap verdict" },
  );
});

void test("a transition keeps the facts it does not change", () => {
  const bound = foldCap(witness, TO_BOUND) as CapFacts;
  assert.equal(transitionCap(bound, intent("REPLAY_BINDING", BOUND)), bound);
  const rejected = transitionCap(bound, intent("BIND", BOUND));
  assert.ok(rejected.tag === "rejected" && rejected.facts === bound);
});

void test("malformed cap rows defer where Python raises or needs its Unicode tables", (t) => {
  const bad = (text: string, position = 1): Case[] => [
    { witness: { ...witness, run: text }, history: [] },
    { witness, history: [row(position, close, text)] },
    { witness, history: rows(intent("RESERVE_NEW", reserve("1", "FIX", text))) },
    { witness, history: rows(intent("BIND", bind(FIX, text, "w"))) },
    { witness, history: rows(intent("RECORD", verdict(BOUND, true, text))) },
  ];
  const malformed = ["", "  ", "a\nb", "a\u007f"].flatMap((text) => bad(text));
  const wide = ["é", "a\u2028b", "\ud800", "\u200b"].flatMap((text) => bad(text));
  const python = oracle(PYTHON, malformed, scratch(t).env) as Shown[];
  for (const [i, item] of malformed.entries()) {
    assert.equal(python[i]?.raises, "ValueError");
    assert.deepEqual(
      attempt(() => fold(item)),
      { defer: "invalid cap identity" },
    );
  }
  for (const item of wide)
    assert.deepEqual(
      attempt(() => fold(item)),
      { defer: "non-ASCII cap identity" },
    );
  for (const position of [1.5, Number.NaN, 2 ** 60])
    assert.deepEqual(
      attempt(() => foldCap(witness, [row(position, close)])),
      { defer: "inexact cap position" },
    );
});

/** Histories near the legal path, with reused IDs, amended rows and shuffled positions. */
function generate(next: () => number): Case {
  const chance = (p: number) => next() < p;
  const near = (i: number) => (chance(0.03) ? i - 1 : i);
  const reservation = () =>
    reserve(
      pick(next, ["0", "1", "2"]),
      chance(0.3) ? "ORIGINAL" : "FIX",
      chance(0.04) ? "other" : "cycle",
    );
  let active = reservation();
  let binding = bind(active, "s0", "w0");
  const history: CapEvidence[] = [];
  const bindings: CapBinding[] = [];
  const length = Math.floor(next() * 9);
  let events: CapEvent[] = ["RESERVE_NEW"];
  for (let i = 0; i < length; i++) {
    const event = chance(0.12) ? pick(next, EVENTS) : pick(next, events);
    let evidence: CapObservation | null = null;
    if (event === "RESERVE_NEW" || event === "RESERVE_CURRENT") {
      if (event === "RESERVE_NEW")
        active = bindings.length && chance(0.3) ? pick(next, bindings).reservation : reservation();
      evidence = active;
      events = ["BIND", "RESERVE_NEW", "RESERVE_CURRENT"];
    } else if (event === "BIND" || event === "REPLAY_BINDING") {
      if (event === "BIND") {
        const worker = chance(0.05) ? "ordinary" : `w${Math.floor(next() * 8)}`;
        binding = bind(active, `s${Math.floor(next() * 8)}`, worker);
        bindings.push(binding);
      }
      evidence = chance(0.05) ? { ...binding, worker: "w9" } : binding;
      events = ["REPLAY_BINDING", "RECORD", "RESERVE_NEW", "INSPECT"];
    } else if (event !== "INSPECT") {
      evidence = verdict(binding, chance(0.8));
      events = ["REPLAY_VERDICT", "INSPECT"];
    }
    const action = chance(0.05) ? close : intent(event, evidence);
    const last = history.at(-1);
    if (last && chance(0.08)) history.push({ ...last, position: chance(0.5) ? i : last.position });
    history.push(row(near(i), action, `r${near(i)}`));
  }
  if (chance(0.3)) history.sort(() => next() - 0.5);
  return { witness, history };
}

void test("seeded cap histories fold as in Python", (t) => {
  const next = random(617);
  const total = Number(process.env.AO_L4B_CAP_COUNT ?? 2000);
  const shown = compare(
    t,
    Array.from({ length: total }, () => generate(next)),
  );
  const seen = new Set(shown.map(summary));
  for (const state of ["SPENT", "RESERVED", "BOUND", "RECORDED", "closed", "CLOSED"])
    assert.ok(seen.has(state), state);
  assert.ok(seen.has("ILLEGAL_TRANSITION") && seen.has("CONFLICTING_EVIDENCE"));
});
