// Differential parity for `acceptedUpdate`: Python's real `_accepted_update` (orch_review_cap) with
// `shadow_match`, `selected_review`, `_scope_receipts` and `observe_decision` stubbed and recorded,
// against the port with recording hooks, on the same catalog, assets, offers, policy and rounds. The
// answer is the accepted round's index, or the ValueError text, and every hook call with its
// arguments as the production adapters must pass them.
import test from "node:test";

import fc from "fast-check";

import type { YamlMap } from "../../core/yaml.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { acceptedUpdate, truthy } from "./entry.ts";
import type { Row, UpdatePorts } from "./entry.ts";
import { A, B, C, D, compare, json, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";
import { catalogFiles, often, reviewRow, toMap } from "./update-harness.process.test.ts";

const body = String.raw`
from types import SimpleNamespace as NS
refs, router, scope = core._refs, mod("orch_identity_shadow_router"), mod("orch_scope")
views = mod("orch_assets")
NOW = datetime.datetime(2026, 12, 23, 12, 0, tzinfo=datetime.timezone.utc)

def accepted(case):
    rounds = case["rounds"]
    calls.clear()
    at = lambda row: next(i for i, item in enumerate(rounds) if item is row)
    refs.shadow_match = lambda row, admitted, reader, namespace, aliases=None, target=None: note(
        "shadowMatch", case["shadow"][at(row)], at(row), admitted, reader, namespace)
    cap.selected_review = lambda core, path, aliases, row, final, root, a, assets, options, required=None: note(
        "selectedReview", case["selected"][at(row)], at(row))
    scope._scope_receipts = lambda core, path, repo, ref, aliases, legacy, events=(), ref_key=None, names=None: note(
        "scopeRows", case["scope"], path, repo, ref, legacy, list(events))
    router.observe_decision = lambda core, reader, active_allow=None, **kw: note("observeDecision", None, reader, active_allow)
    a = NS(risk=case.get("risk"), review_discovery=case.get("discovery"), available=case.get("available"))
    preflight = NS(item=case.get("item"), repo_dir="/repo", catalog_path=case["catalog"], assets_path=case["assetsPath"])
    policy = NS(ref=case.get("ref"), repo=case.get("repo"), aliases={}, ledger_path=case.get("ledger"),
                assets=views.effective_asset_view(case["assets"], None), options=case["options"],
                required=case["required"], parsed=case["parsed"], now=NOW, names=None)
    try:
        found = cap._accepted_update(core, a, preflight, policy, rounds, case["final"], case["base"], case["head"])
    except ValueError as exc:
        return ["ValueError", str(exc), list(calls)]
    return [None if found is None else at(found), list(calls)]
OPS = {"accepted": accepted}
`;

const files = catalogFiles();
const NOW = { ms: Date.UTC(2026, 11, 23, 12, 0), offsetMinutes: 0 };
const EVENTS = ["select-floor", "select-receipt", "select"];

/** The port on one case, with hooks that record what the production adapters must pass. */
function accepted(raw: unknown): unknown {
  const k = raw as Row;
  const rounds = k.rounds as Row[];
  const calls: unknown[][] = [];
  const at = (row: Row) => rounds.indexOf(row);
  const ports: UpdatePorts = {
    shadowMatch: (row, admitted) => {
      calls.push(["shadowMatch", at(row), admitted, "cap-update", k.repo ?? null]);
      return (k.shadow as boolean[])[at(row)] as boolean;
    },
    selectedReview: (row) => {
      calls.push(["selectedReview", at(row)]);
      return (k.selected as boolean[])[at(row)] as boolean;
    },
    scopeRows: () => {
      const legacy = k.item === undefined || k.item === null;
      calls.push(["scopeRows", k.ledger, k.repo, k.ref, legacy, EVENTS]);
      return (k.scope as unknown[]).map(toMap) as YamlMap[];
    },
    observeDecision: (allow) => void calls.push(["observeDecision", "cap-update", allow]),
  };
  const input = {
    rounds,
    final: k.final as Row,
    base: k.base as string,
    head: k.head as string,
    item: truthy(k.item),
    ref: k.ref,
    repo: k.repo,
    ledgerPath: k.ledger,
    required: k.required,
    risk: k.risk,
    discovery: { reviewDiscovery: k.discovery, available: k.available },
    assets: toMap(k.assets) as YamlMap,
    options: k.options as Row,
    parsed: k.parsed as Row,
    now: NOW,
    catalogPath: k.catalog as string,
    assetsPath: k.assetsPath as string,
  };
  try {
    const found = acceptedUpdate(input, ports);
    return [found === undefined ? null : at(found), json(calls)];
  } catch (error) {
    if (error instanceof PyValueError) return ["ValueError", error.message, json(calls)];
    throw error;
  }
}

const OPTIONS = { scoped_cross_family_requirement: false, cross_family_high_risk: false };
const updateRow = reviewRow(C, D).chain((row) =>
  fc
    .record({
      full_rebase: often<unknown>(true, 1, false, undefined),
      cap_decision: often<unknown>("land", "ask", undefined),
      ref: often<unknown>("PR-7", "pr-7", " PR-7 ", "PR-8", "github.com/o/r#1", 5, undefined),
      // Spellings the catalog cannot resolve: the update asks to restore the model.
      implementer: often<unknown>(
        undefined,
        "unknown-7",
        "café+other\u200b",
        "",
        "alpha-one and beta-one",
      ),
    })
    .map(({ implementer, ...extra }) =>
      json({ ...row, ...extra, ...(implementer === undefined ? {} : { implementer }) }),
    ),
);
const flags = fc.array(often(true, false), { minLength: 3, maxLength: 3 });
const FIELDS = {
  rounds: fc.array(updateRow, { minLength: 0, maxLength: 3 }),
  shadow: flags,
  selected: flags,
  item: fc.constantFrom<unknown>("PR-7", null),
  ref: often<unknown>("PR-7", "pr-7", " PR-7 ", "github.com/o/r#1", null),
  repo: often<unknown>("acme/app", "", null),
  ledger: often<unknown>("/ledger.jsonl", "", null),
  required: fc.constantFrom<unknown>(false, true, true, 1, 0),
  risk: fc.constantFrom<unknown>(undefined, "low", "high", "", "medium"),
  discovery: fc.constantFrom<unknown>(
    undefined,
    "lab:beta-one,lab:alpha-two",
    "lab:alpha-two",
    "lab:beta-one, lab:alpha-one",
    "",
  ),
  available: often<unknown>(undefined, "lab:beta-one"),
  assets: often<unknown>(
    { providers: [{ id: "lab" }] },
    {},
    { providers: [{ id: "lab" }], preferences: { below_tier: "proceed" } },
  ),
  options: often<unknown>(
    OPTIONS,
    { ...OPTIONS, cross_family_high_risk: "strict" },
    { ...OPTIONS, cross_family_high_risk: true },
    { ...OPTIONS, scoped_cross_family_requirement: true },
    { ...OPTIONS, scoped_cross_family_requirement: 1 },
    { ...OPTIONS, scoped_cross_family_requirement: "strict" },
    {},
    { scoped_cross_family_requirement: false },
  ),
  parsed: fc.constantFrom<unknown>(
    {},
    { "Review-options": { cross_family_high_risk: true } },
    { "Review-options": { cross_family_high_risk: "strict" } },
    { "Review-options": { cross_family_high_risk: 1 } },
    { "Review-options": { cross_family_high_risk: false } },
    { "Review-options": "x" },
  ),
  scope: often<unknown>(
    [],
    [{ role: "reviewer", complexity: "hard", base: C, head: D }],
    [{ role: "reviewer", complexity: "trivial" }],
    [{ role: "implementer", complexity: "hard" }],
    [{ role: "reviewer", complexity: "frontier", base: A, head: B }],
  ),
};
const toCase = (fields: Record<string, unknown>) =>
  json({
    ...fields,
    final: { base: A, head: B, cap_decision: "land" },
    base: C,
    head: D,
    catalog: files.catalog,
    assetsPath: files.assets,
  });
const caseArb = fc.record(FIELDS).map(toCase);

/** A clean update on C..D by `alpha-two` (same family) or `beta-one`, for an author of either tier. */
const update = fc
  .record({
    implementer: fc.constantFrom("alpha-one", "a1", "alpha-one-mini"),
    same: fc.boolean(),
    run_id: fc.constantFrom("r1", "r2"),
  })
  .map(({ same, ...fields }) => ({
    ...fields,
    full_rebase: true,
    cap_decision: "land",
    ref: "PR-7",
    model: same ? "alpha-two" : "beta-one",
    family: same ? "alpha" : "beta",
    provider: "lab",
    effort: "high",
    relation: same ? "same-family" : "cross-family",
    role: "reviewer",
    author_family: "alpha",
    dirty: false,
    evidence: ["clean"],
    base: C,
    head: D,
    result: "clean",
  }));
const HARD = { role: "reviewer", complexity: "hard", base: C, head: D };
const TRIVIAL = { role: "reviewer", complexity: "trivial" };
/**
 * Required updates whose same-family review stands only where the reviewer floor leaves no other
 * family usable: the floor follows the required risk, the scope row of the exact range before the
 * general one, and the offers, where `routed-9` (52) and `beta.two` (55) sit between tier floors.
 */
const floorArb = fc
  .record({
    ...FIELDS,
    rounds: fc.array(update, { minLength: 1, maxLength: 2 }),
    shadow: fc.constant([true, true, true]),
    selected: fc.constant([true, true, true]),
    item: fc.constant("PR-7"),
    ref: fc.constant("PR-7"),
    repo: fc.constant("acme/app"),
    ledger: fc.constant("/ledger.jsonl"),
    required: fc.constantFrom<unknown>(true, 1),
    discovery: fc.constantFrom<unknown>(
      "lab:alpha-two,lab:routed-9",
      "lab:alpha-two,lab:beta.two",
      "lab:alpha-two,lab:alpha-one-mini,lab:nofam-1",
      "lab:routed-9",
      "lab:alpha-two",
      undefined,
    ),
    available: fc.constant(undefined),
    assets: fc.constant({ providers: [{ id: "lab" }] }),
    options: fc.constantFrom<unknown>(
      OPTIONS,
      { ...OPTIONS, cross_family_high_risk: "strict" },
      { ...OPTIONS, cross_family_high_risk: "yes" },
      { ...OPTIONS, scoped_cross_family_requirement: "yes" },
      { ...OPTIONS, scoped_cross_family_requirement: 2 },
    ),
    parsed: fc.constantFrom<unknown>(
      { "Review-options": { cross_family_high_risk: true } },
      { "Review-options": { cross_family_high_risk: 1 } },
      { "Review-options": { cross_family_high_risk: "yes" } },
      { "Review-options": { cross_family_high_risk: 2 } },
      {},
    ),
    scope: fc.constantFrom<unknown>(
      [],
      [HARD],
      [TRIVIAL],
      [HARD, TRIVIAL],
      [TRIVIAL, HARD],
      [{ ...HARD, head: B }, TRIVIAL],
    ),
  })
  .map(toCase);

void test("acceptedUpdate matches Python's _accepted_update and its hook calls", () => {
  const ops: Op[] = sample(caseArb, 900, 617_53).map((item) => ["accepted", item]);
  compare(ops, { accepted }, body, [
    '["ok",[null,',
    '["ok",[0,',
    '["ok",[1,',
    '["ok",[2,',
    '["ok",["ValueError","restore model',
    '["crash","KeyError"]',
    '"scopeRows"',
    '["observeDecision","cap-update",true]',
  ]);
});

void test("acceptedUpdate matches Python where the reviewer floor decides a same-family update", () => {
  const ops: Op[] = sample(floorArb, 400, 617_54).map((item) => ["accepted", item]);
  compare(ops, { accepted }, body, ['["ok",[null,', '["ok",[0,', '["ok",[1,', '"scopeRows"']);
});

void test("acceptedUpdate applies the shared provider's policy to an alias", () => {
  const [seed] = sample(floorArb, 1, 618);
  const ops: Op[] = [true, false].map((pay_per_use) => [
    "accepted",
    {
      ...seed,
      rounds: [
        {
          ...sample(update, 1, 618)[0],
          implementer: "alpha-one-mini",
          model: "alpha-two",
          family: "alpha",
          relation: "same-family",
        },
      ],
      options: OPTIONS,
      parsed: { "Review-options": { cross_family_high_risk: true } },
      scope: [TRIVIAL],
      assets: { providers: [{ id: "lab", aliases: ["route"], pay_per_use }] },
      discovery: "route:beta-one",
    },
  ]);
  compare(ops, { accepted }, body, ['["ok",[null,', '["ok",[0,']);
});
