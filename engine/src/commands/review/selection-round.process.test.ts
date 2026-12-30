// review-round with `--selection` (A2b, Part of #617): Python's real review_round_cmd and
// _load_selection over a temp ledger, with the rest of the round stubbed as in the B4f4b
// differential, against runReviewRound with the selection ports over the same ledger and assets.
// A bound receipt records the round under its worker run and reviewer, and a receipt Python refuses
// with fixed text prints its action with rc 1. A fresh select, a retry, a range only git matches,
// and a round that defers after the receipt loads all defer before anything prints, with the
// arguments as given. Without the selection ports, `--selection` still defers; an empty one names
// no receipt.
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { parseAssets } from "../../core/assets.ts";
import { runReviewRound } from "./entry.ts";
import type { Row, SelectionPorts } from "./entry.ts";
import { Defer } from "./report-text.ts";
import { body, roundPorts, temp } from "./round-harness.process.test.ts";
import type { State } from "./round-harness.process.test.ts";
import { BOUND, ledger, RECEIPT, SEL, without } from "./selection-harness.process.test.ts";
import { B, compare, python } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";

// The receipt read runs for real but for its assets and clock, which it reads without a note.
const BODY = `${body}
REAL_LOAD = rounds._load_selection

def selected_op(ns, st, home):
    os.environ["HOME"] = home
    del calls[:]
    out = io.StringIO()
    def load(core_, a_):
        reads = dict(_assets_at=lambda path, **kwargs: yaml.parse_assets_yaml(st["assets"]) or {},
                     get_now=lambda iso=None: FIXED)
        with patched(core, **reads):
            return REAL_LOAD(core_, a_)
    with stubbed(st), patched(rounds, _load_selection=load), contextlib.redirect_stdout(out):
        rc = rounds.review_round_cmd(core, argparse.Namespace(**ns))
    return [rc, out.getvalue(), list(calls)]

OPS["selected"] = selected_op
`;
/** The harness's FIXED clock, in epoch microseconds. */
const NOW = Date.parse("2026-12-22T09:30:15+00:00") * 1000;
const OPTIONS = {
  max_self_passes: 2,
  max_rounds: 3,
  on_cap: "stop",
  post_cap_fix_review: "never",
  stop_on_regression: false,
  after_cap_blocking: [],
};
const STATE: State = {
  warning: null,
  compat: null,
  assets: "",
  assets_error: false,
  target: null,
  repo: "r",
  checkout_repo: "r",
  admission: null,
  project_error: null,
  options: { checkout: OPTIONS, target: OPTIONS, none: OPTIONS },
  checkout_ref: null,
  rc: 0,
  turn: {
    n: 1,
    raise: null,
    message: "",
    mutate: {},
    extra: {},
    ci: [[], [], []],
    snapshot: null,
    total: 0,
    rung: null,
    written: true,
    fix_round: false,
    retries: [],
  },
};
const state = (patch: Partial<State> = {}): State => ({ ...STATE, ...patch });
// A receipt fresh at the harness's clock, and its binding.
const FRESH = { ...RECEIPT, ts: "2026-12-22T09:00:00+00:00" };
const BINDING = { ...BOUND, ts: "2026-12-22T09:10:00+00:00" };
let made = 0;
/** A temp ledger of `rows`. */
const at = (...rows: Row[]): string => {
  const path = join(temp, `selection-round-${made++}.jsonl`);
  writeFileSync(path, ledger(...rows));
  return path;
};
const IMPLEMENTER = ["--implementer", "claude-opus-5-5"];
const round = (path: string, ...flags: string[]): string[] => [
  "review-round",
  "--ref",
  "v1",
  "--selection",
  SEL,
  "--result",
  "clean",
  ...IMPLEMENTER,
  "--head",
  B,
  "--ledger",
  path,
  ...flags,
];
const TTL = "preferences:\n  selection:\n    receipt_ttl_hours: x\n";

/** `_load_selection`'s reads over the state's assets and the op's ledger. */
function selectionPorts(s: State): (a: Row) => SelectionPorts {
  return (a) => {
    const ap = typeof a.assets === "string" && a.assets !== "" ? a.assets : "/assets.yaml";
    const ledgerPath = typeof a.ledger === "string" && a.ledger !== "" ? a.ledger : `${ap}.jsonl`;
    const load = parseAssets(s.assets, ap);
    const assets = load.ok ? load.assets : new Map();
    return {
      ap,
      ledger: ledgerPath,
      assets: () => assets,
      now: () => NOW,
      identity: () => false,
      matchesRepo: (bound, receipt) => bound === "r" && receipt === "r",
    };
  };
}

/** The round with or without the selection ports. A deferred round prints nothing and leaves the
 *  arguments as given, since Python reruns the whole command. */
function selected(ns: unknown, s: unknown, home: unknown, ported = true): unknown {
  const [out, calls]: [string[], unknown[][]] = [[], []];
  const a = ns as Row;
  const given = JSON.stringify(a);
  const ports = roundPorts(a, s as State, home as string, out, calls);
  const selection = ported ? { selection: selectionPorts(s as State) } : {};
  try {
    const rc = runReviewRound(a, { ...ports, ...selection });
    return [rc, out.map((line) => `${line}\n`).join(""), calls];
  } catch (error) {
    if (error instanceof Defer && (out.length > 0 || JSON.stringify(a) !== given))
      throw new Error(`a deferred round printed ${JSON.stringify(out)} or changed its arguments`);
    throw error;
  }
}

/** Python's namespace for each argv. */
function parsed(argvs: readonly (readonly string[])[]): Row[] {
  const answers = python(
    BODY,
    argvs.map((argv): Op => ["parse", argv]),
  );
  return answers.map((answer, index) => {
    const ns = (answer as unknown[])[1] as Row | null;
    assert.ok(ns !== null, JSON.stringify(argvs[index]));
    return ns;
  });
}

const bound = at(FRESH, BINDING);
// Rounds Python finishes from the receipt: each answers, none defers.
const ANSWERED: readonly (readonly [readonly string[], State])[] = [
  [round(bound), state()],
  [round(bound), state({ warning: "drift" })],
  [round(bound, "--finding-class", "follow-up=1"), state()],
  [round(at(FRESH, { ...BINDING, effective: "openai:gpt-6-3-astra@low" })), state()],
  [round(bound), state({ compat: "skill 2.0 required", warning: "drift" })],
  [round(bound), state({ assets: TTL })],
  // The refusals Python prints with fixed text, then rc 1.
  [round(at()), state({ warning: "drift" })],
  [round(at(FRESH, FRESH, BINDING)), state()],
  [round(at({ ...FRESH, risk: "x" }, BINDING)), state()],
  [round(at({ ...FRESH, ts: "2026-12-20T00:00:00+00:00" })), state()],
  [round(at(FRESH)), state({ assets: TTL })],
  // A receipt that is not a reviewer's: the fresh select.
  [round(at({ ...FRESH, role: "implementer" }, { ...BINDING, role: "implementer" })), state()],
  [round(at({ ...FRESH, role: "implementer" })), state()],
  [round(at({ ...FRESH, role: "orchestrator", complexity: null, risk: null })), state()],
  [round(at(FRESH, { ...BINDING, role: "implementer", model: "it's a model" })), state()],
  [round(at({ ...FRESH, role: "implementer" }), "--available", "a b.txt"), state()],
  [round(bound).map((flag) => (flag === SEL ? "bad id" : flag)), state()],
];
// Where Python prints a retry or what git decides, or the round defers once the
// receipt loads: TypeScript hands the whole command back. Each names what Python's answer holds.
const RETRY = "then run orch.py review-round --repo-name r --ref v1";
const DEFERRED: readonly (readonly [readonly string[], string])[] = [
  [round(at(FRESH)), RETRY],
  [round(bound, "--run-id", "r1"), RETRY],
  [round(at(FRESH, { ...BINDING, ref: "v2" })), RETRY],
  [round(at(FRESH, { ...BINDING, base: "a".repeat(40), head: "c".repeat(40) })), RETRY],
  [round(at(FRESH, without(BINDING, "worker_run"))), RETRY],
  // The bound reviewer is the implementer's own model: Python records it here, as only its harness
  // thread refuses it, which the port does not read.
  [round(at(FRESH, { ...BINDING, effective: "anthropic:claude-opus-5-5@high" })), '"record"'],
];

void test("a --selection round records under the receipt's worker run and reviewer, or prints the refusal, as Python does (A2b)", () => {
  const namespaces = parsed(ANSWERED.map(([argv]) => argv));
  const ops = namespaces.map((ns, index): Op => ["selected", ns, ANSWERED[index]?.[1], temp]);
  compare(ops, { selected: (ns, s, home) => selected(ns, s, home) }, BODY, [
    '"run_id":"w-1"',
    '"model":"gpt-6-3-astra","effort":"high"',
    '"model":"gpt-6-3-astra","effort":"low"',
    "warning: drift",
    "hold review-round; skill 2.0 required",
    "run orch.py ledger-check for missing or duplicate receipts",
    "run orch.py ledger-check to inspect the invalid receipt",
    "receipt expired or dated in the future",
    "set preferences.selection.receipt_ttl_hours to a positive integer",
    "pass the run ID printed by select with --selection",
    "run orch.py select --role reviewer",
    "save current provider:model offers",
  ]);
  // None of them defers: a defer here would hide a wrong answer.
  for (const op of ops)
    assert.doesNotThrow(() => selected(op[1], op[2], op[3]), JSON.stringify(op));
});

void test("a --selection round Python finishes otherwise defers first, and without the selection ports it defers (A2b)", () => {
  const namespaces = parsed(DEFERRED.map(([argv]) => argv));
  const said = python(
    BODY,
    namespaces.map((ns): Op => ["selected", ns, state(), temp]),
  );
  for (const [index, ns] of namespaces.entries()) {
    const [argv, text] = DEFERRED[index] ?? [[], ""];
    const answer = JSON.stringify(said[index]);
    assert.ok(answer.startsWith('["ok",') && answer.includes(text), answer);
    assert.throws(() => selected(ns, state(), temp), Defer, JSON.stringify(argv));
  }
  const [ns] = parsed([round(bound)]);
  assert.throws(() => selected(ns, state(), temp, false), Defer);
  // An empty --selection names no receipt (`_opt_str` is falsy): the round runs without the ports.
  const [empty] = parsed([round(bound).map((flag) => (flag === SEL ? "" : flag))]);
  const unported = { selected: (n: unknown, s: unknown, h: unknown) => selected(n, s, h, false) };
  const families = ["action: pass --run-id from the independent reviewer run"];
  compare([["selected", empty, state(), temp]], unported, BODY, families);
  assert.doesNotThrow(() => selected(empty, state(), temp, false));
});
