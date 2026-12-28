// `attach` and `identifier` against orch_review_adjudicate.py: the same dispositions, or Python's
// message.
import assert from "node:assert/strict";
import test from "node:test";

import {
  ACCEPTED,
  ATTACH,
  boxed,
  NOTE,
  python,
  REFUSED,
  type Ledger,
  type Row,
} from "../../../tooling/parity/adjudication-fixture.ts";
import { parseJson } from "../selection/io.ts";
import { Defer } from "./report-text.ts";
import { attach, identifier } from "./review-adjudicate.ts";

function native(given: Ledger): unknown {
  const events = given.events.map((row) => parseJson(JSON.stringify(row)) as Row);
  try {
    const out = attach(given.rounds, () => events);
    if ("message" in out) return out;
    return { linked: out.rows.map((row) => row._adjudications ?? null) };
  } catch (error) {
    if (error instanceof Defer) return { crash: true };
    throw error;
  }
}

for (const [name, given] of Object.entries({ ...ACCEPTED, ...REFUSED }))
  await test(`attach: ${name}`, () => {
    const real = boxed(given, (box) => python(ATTACH, [box.ledger, given.rounds], box.env.env));
    assert.deepEqual(native(given), real);
    assert.equal(Object.hasOwn(real as Row, "linked"), Object.hasOwn(ACCEPTED, name));
  });

await test("identifier escapes and orders as json.dumps(sort_keys=True)", () => {
  const data = { note: NOTE, "k\uffff": "a", "k\ud83c\udf4e": "b", "\u00e9": "\ud800", B: "/" };
  const row = { repo: "orchard", ref: "item-\u00e9", run_id: "run-00", head: "" };
  const real = python(
    "import orch_review_adjudicate as a; print(json.dumps(a.identifier(*given)))",
    [data, row],
  );
  assert.equal(identifier(data, row), real);
});

await test("a caller without the history still defers an adjudicated round", () => {
  assert.throws(() => attach(ACCEPTED["one accepted risk"]?.rounds ?? []), Defer);
});
