import assert from "node:assert/strict";
import { test } from "node:test";

import oracle from "./fixtures/promotion.json" with { type: "json" };
import { UnsupportedBacklog, type Row } from "./identity.ts";
import { evaluatePromotion } from "./promotion.ts";
import { backlogMicros } from "./timestamp.ts";

const now = backlogMicros(oracle.now) ?? 0;
const options = { now, repo: "widget", ref: oracle.reference, severity: oracle.filed };

function entries(rows: readonly Row[]) {
  return rows.map((row, offset) => ({ line: offset + 1, row, source: JSON.stringify(row) }));
}

void test("preserved Python oracle promotes P3 to P2 from three contexts", () => {
  const ledger = entries(oracle.rows);
  assert.deepEqual(evaluatePromotion(ledger, ledger, options), oracle.expected);
});

void test("equal priority and scores below the next threshold leave severity unchanged", () => {
  const ledger = entries(oracle.rows);
  assert.equal(evaluatePromotion(ledger, ledger, { ...options, severity: "P2" }), null);
  const twoContexts = ledger.filter(({ line }) => line !== 3);
  assert.equal(evaluatePromotion(twoContexts, ledger, options), null);
});

void test("an exact threshold tie promotes", () => {
  const ledger = entries(oracle.rows);
  const policy = '{"thresholds":{"P2":6e0}}';
  assert.deepEqual(evaluatePromotion(ledger, ledger, { ...options, priority: policy }), {
    ...oracle.expected,
    thresholds: { P0: 20, P1: 10, P2: 6 },
  });
});

void test("Python scopes skill reach by raw aliases and qualified dispatch identity", () => {
  const ledger = entries(oracle.rows);
  const local = {
    ...options,
    policyRepo: "widget",
    policyForge: "example/widget",
    priority: '{"default_reach":"skill"}',
  };
  const skill = { ...oracle.expected, reach: "skill", score: 6.5 };
  for (const dispatch of ["example/widget#8", "https:-github.com-example-widget-issues-8"])
    assert.deepEqual(evaluatePromotion(ledger, ledger, { ...local, dispatch }), skill);
  assert.deepEqual(
    evaluatePromotion(ledger, ledger, { ...local, dispatch: "other/widget#8" }),
    oracle.expected,
  );
  assert.deepEqual(
    evaluatePromotion(ledger, ledger, { ...local, policyRepo: "Widget" }),
    oracle.expected,
  );
  assert.deepEqual(
    evaluatePromotion(ledger, ledger, {
      ...local,
      policyRepo: "Widget",
      aliases: new Map([["Widget", "widget"]]),
    }),
    skill,
  );
});

void test("promotion uses project reach and preserves explicit null independently of assets", () => {
  const ledger = entries(oracle.rows);
  const assets = "preferences: {priority: {default_reach: skill, skill_reach: 4}}";
  for (const [priority, reach, score] of [
    ["{}", "repo", 6],
    ['{"default_reach":null}', null, 6],
    ['{"default_reach":"repo"}', "repo", 6],
    ['{"default_reach":"skill"}', "skill", 7.5],
  ] as const) {
    assert.deepEqual(evaluatePromotion(ledger, ledger, { ...options, assets, priority }), {
      ...oracle.expected,
      reach,
      score,
    });
  }
  const strictAssets = "preferences: {priority: {default_reach: skill, thresholds: {P2: 6.25}}}";
  assert.equal(evaluatePromotion(ledger, ledger, { ...options, assets: strictAssets }), null);
});

void test("Python treats null project priority fields as omitted overrides", () => {
  const ledger = entries(oracle.rows);
  for (const field of ["enabled", "skill_reach", "thresholds"]) {
    const priority = JSON.stringify({ [field]: null });
    assert.deepEqual(evaluatePromotion(ledger, ledger, { ...options, priority }), oracle.expected);
  }
});

void test("promotion applies numeric admission to original local config text", () => {
  const ledger = entries(oracle.rows);
  const skill = '{"default_reach":"skill","skill_reach":4}';
  assert.equal(evaluatePromotion(ledger, ledger, { ...options, priority: skill })?.score, 7.5);
  assert.equal(
    evaluatePromotion(ledger, ledger, { ...options, priority: skill.replace("4", "4e0") }),
    null,
  );
  const priority = '{"thresholds":{"P0":9007199254740993}}';
  assert.throws(() => evaluatePromotion(ledger, ledger, { ...options, priority }), {
    message: "unsafe numeric configuration",
  });
  assert.deepEqual(
    evaluatePromotion(ledger, ledger, { ...options, priority, policyRepo: "other" }),
    oracle.expected,
  );
  assert.throws(
    () =>
      evaluatePromotion(ledger, ledger, {
        ...options,
        assets: "preferences: {backlog: {weights: {reach: 9007199254740993}}}",
      }),
    { message: "unsafe numeric configuration" },
  );
});

void test("latest filing wins and filters future or differently qualified evidence", () => {
  const ledger = entries(oracle.rows);
  const [filed] = ledger.slice(-1);
  assert.ok(filed);
  const released = { ...filed.row, released: true };
  const events = entries([...oracle.rows, released]);
  assert.equal(evaluatePromotion(ledger, events, options), null);
  assert.equal(evaluatePromotion(ledger, [], options), null);
  for (const changed of [{ ts: "2026-12-26T12:00:00.000001Z" }, { issue: "other/widget#8" }]) {
    const evidence = entries(
      oracle.rows.map((row, offset) => (offset === 2 ? { ...row, ...changed } : row)),
    );
    assert.equal(evaluatePromotion(evidence, ledger, options), null);
  }
});

void test("partial filing line information defers before promotion", () => {
  const ledger = entries(oracle.rows);
  const events = ledger.map((entry) => ({
    ...entry,
    source: entry.row.event === "filing" ? entry.source.replace("[1,2", "[1.0,2") : entry.source,
  }));
  assert.throws(() => evaluatePromotion(ledger, events, options), UnsupportedBacklog);
});
