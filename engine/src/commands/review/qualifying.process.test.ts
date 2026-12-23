// Differential parity for `qualifyingReview` and the receipt models: Python's real
// `_qualifying_review`, `receipt_model` and `receipt_author_model` (orch_landing_check,
// orch_review_models) against the port, on one catalog with a local overlay.
import test from "node:test";

import fc from "fast-check";

import { loadCatalog } from "../../reviewer-selection/entry.ts";
import type { Catalog, CatalogModel } from "../../reviewer-selection/entry.ts";
import { qualifyingReview, receiptAuthorModel, receiptModel } from "./entry.ts";
import type { Row } from "./entry.ts";
import { A, B, C, compare, sample } from "./turn-harness.process.test.ts";
import type { Op } from "./turn-harness.process.test.ts";
import { catalogFiles, NAMES, often, reviewRow } from "./update-harness.process.test.ts";

const body = String.raw`
CATALOGS = {}
def catalog(path, assets):
    if path not in CATALOGS:
        CATALOGS[path] = core.load_catalog_with_local(path, assets)
    return CATALOGS[path]
models = mod("orch_review_models")
ident = lambda model: model["id"] if model else None
def qualifying(path, assets, rows, ready, author, family, span, transitions, fixes):
    picked = core._qualifying_review(
        rows, [rows[i] for i in ready], catalog(path, assets), author, family,
        same_family_range=tuple(span) if span is not None else None,
        verified_transitions=transitions, verified_fixes={id(rows[i]) for i in fixes})
    return next((i for i, row in enumerate(rows) if row is picked), None)
OPS = {
    "author": lambda path, assets, name: ident(models.receipt_author_model(core, catalog(path, assets), name)),
    "receipt": lambda path, assets, row: ident(models.receipt_model(core, catalog(path, assets), row)),
    "qualifying": qualifying,
}
`;

const files = catalogFiles();
let loaded: Catalog | undefined;
const catalog = (): Catalog => (loaded ??= loadCatalog(files.catalog, files.assets));
const ident = (model: CatalogModel | undefined) => (model === undefined ? null : model.get("id"));
const at = (rows: Row[], indexes: unknown) =>
  (indexes as number[]).map((index) => rows[index] as Row);

const local: Record<string, (...args: unknown[]) => unknown> = {
  author: (_path, _assets, name) => ident(receiptAuthorModel(catalog(), name)),
  receipt: (_path, _assets, row) => ident(receiptModel(catalog(), row as Row)),
  qualifying: (_path, _assets, rows, ready, author, family, span, transitions, fixes) => {
    const list = rows as Row[];
    const picked = qualifyingReview(
      list,
      at(list, ready),
      catalog(),
      author as Row,
      (family as string | null) ?? undefined,
      {
        sameFamilyRange: span === null ? undefined : (span as [unknown, unknown]),
        verifiedTransitions: transitions as boolean,
        verifiedFixes: new Set(at(list, fixes)),
      },
    );
    return picked === undefined ? null : list.indexOf(picked);
  },
};

/** Mostly every index of `count` rows, sometimes a subset. */
const someOf = (count: number, all: boolean) => {
  const indexes = [...Array(count).keys()];
  return fc.oneof(
    { weight: 4, arbitrary: fc.constant(all ? indexes : []) },
    { weight: 1, arbitrary: fc.subarray(indexes) },
  );
};
const qualifyingOp = fc.array(reviewRow(), { minLength: 1, maxLength: 3 }).chain((rows) =>
  fc.tuple(
    fc.constant(rows),
    someOf(rows.length, true),
    fc.oneof(
      { weight: 10, arbitrary: fc.constant<Row>({ model: "alpha-one" }) },
      {
        weight: 1,
        arbitrary: fc.constantFrom<Row>(
          { model: "a1" },
          { model: "local-alpha" },
          {},
          { model: "alpha-two" },
          { model: "nofam-1" },
          { model: "beta-two" },
          { model: "unknown-7" },
          { model: 5 },
        ),
      },
    ),
    often<string | null>("alpha", "beta", null),
    fc.oneof(
      { weight: 3, arbitrary: fc.constant(null) },
      { weight: 3, arbitrary: fc.constant([A, B]) },
      { weight: 1, arbitrary: fc.constantFrom([A, C], [C, B]) },
    ),
    often(false, true),
    someOf(rows.length, false),
  ),
);

void test("qualifyingReview and the receipt models match Python", () => {
  const where = [files.catalog, files.assets] as const;
  const ops: Op[] = [];
  for (const name of NAMES) ops.push(["author", ...where, name]);
  for (const name of NAMES)
    for (const event of [undefined, "implementation"])
      ops.push([
        "receipt",
        ...where,
        { model: name, family: "beta", provider: "lab", effort: "high", event },
      ]);
  for (const row of sample(reviewRow(), 300, 617_51)) ops.push(["receipt", ...where, row]);
  const samples = sample(qualifyingOp, 1500, 617_52);
  for (const args of samples) ops.push(["qualifying", ...where, ...args]);
  compare(JSON.parse(JSON.stringify(ops)) as Op[], local, body, [
    '["ok","alpha-one"]',
    '["ok","local-alpha"]',
    '["ok","lab/routed-9"]',
    '["ok",null]',
    '["ok",0]',
    '["ok",1]',
    '["ok",2]',
  ]);
});
