import assert from "node:assert/strict";
import { test } from "node:test";

import { distinctOccurrences, type DatedRow } from "./distinct.ts";
import collision from "./fixtures/collision.json" with { type: "json" };
import { BacklogIdentity, UnsupportedBacklog } from "./identity.ts";

const states = [
  { repo: "example/widget", number: 8, state: "open", fresh: true },
  { repo: "example/widget", number: 9, state: "open", fresh: true },
] as const;
const aliases = new Map([["old-widget", "widget"]]);

for (const [index, fixture] of collision.cases.entries()) {
  void test(`one cached repo, collision order ${index + 1} agrees with Python keys and observations`, () => {
    const model = new BacklogIdentity("widget", aliases, states);
    assert.deepEqual(
      fixture.rows.map((row) => model.ledgerIdentity(row.issue, row.repo)),
      fixture.identity,
    );
  });
}

void test("qualified and alias queries retain both cached repos before observing their states", () => {
  const both = [
    ...states,
    { repo: "other/widget", number: 8, state: "closed", fresh: true },
  ] as const;
  const alias = new BacklogIdentity("old-widget", aliases, both);
  assert.deepEqual(alias.ledgerIdentity("example/widget#8", "widget"), {
    key: ["example/widget", 8],
    forge: "example/widget",
    observation: ["open", true],
  });
  assert.deepEqual(alias.ledgerIdentity("other/widget#8", "widget"), {
    key: ["other/widget", 8],
    forge: "other/widget",
    observation: ["closed", true],
  });
  assert.deepEqual(alias.ledgerIdentity("#8", "widget"), {
    key: ["widget", 8],
    forge: null,
    observation: [null, false],
  });
  const qualified = new BacklogIdentity("example/widget", aliases, both);
  assert.deepEqual(qualified.key("example/widget#8", "widget"), ["widget", 8]);
  assert.deepEqual(qualified.key("other/widget#8", "widget"), ["other/widget", 8]);
});

void test("current and historical issue refs stay distinct from repo reach in PR context", () => {
  const model = new BacklogIdentity("example/widget", aliases, states);
  assert.deepEqual(
    model.ledgerIdentity(" https://redirect.github.com/Example/Widget/issues/8/ ", "old-widget"),
    { key: ["widget", 8], forge: "example/widget", observation: ["open", true] },
  );
  assert.deepEqual(model.key("#8", null), [null, 8]);
  assert.equal(model.key("#2147483648", null), null);
  assert.equal(model.key("https:-github.com-example-widget-issues-8", "widget"), null);
  assert.deepEqual(
    model.ledgerIdentity("https:-github.com-example-widget-issues-8", "old-widget"),
    { key: ["widget", 8], forge: "example/widget", observation: ["open", true] },
  );
  assert.deepEqual(model.ledgerIdentity("8", "old-widget"), {
    key: ["widget", 8],
    forge: "example/widget",
    observation: ["open", true],
  });
  assert.deepEqual(
    model.context({ ref: "https:-github.com-example-widget-pull-8", repo: "old-widget" }),
    ["widget", "#8"],
  );
  assert.deepEqual(model.context({ event: "gate", ref: "ignored/example/widget#8" }), [
    "widget",
    "#8",
  ]);
  assert.deepEqual(model.context({ event: "review-round", ref: "PR-008", repo: "old-widget" }), [
    "widget",
    "#008",
  ]);
});

void test("friction dedup uses gate kind, ref/run/issue precedence and microsecond boundaries", () => {
  const model = new BacklogIdentity("widget", aliases, []);
  const signal = {
    event: "friction",
    repo: "old-widget",
    signature: "hold:land-check:dirty-range",
  };
  const rows: DatedRow[] = [
    [6, { ...signal, ref: "PR-2" }, 3_600_000_000],
    [1, { ...signal, ref: "pr-2", run_id: "unused" }, 0],
    [3, { ...signal, ref: "PR-2" }, 3_599_999_999],
    [2, { ...signal, ref: "PR-2" }, 3_599_999_999],
    [4, { ...signal, ref: "wrapper", source: "wrapper", run_id: "run", issue: "#8" }, 1],
    [5, { ...signal, run_id: "run", issue: "#9" }, 2],
    [7, { ...signal, issue: "#8" }, 2],
    [8, { ...signal, issue: "#8", signature: "hold:land-check:checks-pending" }, 2],
    [9, { ...signal, issue: "#8", unlinked: true }, 2],
    [10, { event: "complete", issue: "#8", outcome: "ok" }, 2],
  ];
  assert.deepEqual(
    distinctOccurrences(rows, model, 1).map(([line]) => line),
    [6, 3, 5, 7, 9, 10],
  );
});

void test("identity lookup keeps stale closure, resolves a sole cached repo and stops unsupported Unicode", () => {
  const model = new BacklogIdentity("widget", aliases, [
    ...states,
    { repo: "OTHER/widget", number: 6, state: "closed", fresh: false },
  ]);
  assert.equal(model.observedRepo(["widget", 6]), "other/widget");
  assert.deepEqual(model.ledgerIdentity("#6", "widget"), {
    key: ["widget", 6],
    forge: null,
    observation: ["closed", false],
  });
  assert.equal(model.observedRepo(["widget", 7]), null);
  assert.throws(() => model.repository("widgét"), UnsupportedBacklog);
});

void test("Python-only case matches stop before a forge reference is dropped or treated as generic", () => {
  const model = new BacklogIdentity("widget", aliases, states);
  assert.throws(
    () => model.ledgerIdentity("https://gİthub.com/example/widget/issues/8/", "widget"),
    UnsupportedBacklog,
  );
  assert.throws(
    () => model.context({ ref: "https:-gıthub.com-example-widget-pull-8", repo: "widget" }),
    UnsupportedBacklog,
  );
});

void test("changing a returned observation does not change the stored forge observation", () => {
  const model = new BacklogIdentity("widget", aliases, states);
  const item = model.ledgerIdentity("#8", "widget");
  assert.ok(item);
  item.observation[0] = "closed";
  assert.deepEqual(model.ledgerIdentity("#8", "widget")?.observation, ["open", true]);
});
