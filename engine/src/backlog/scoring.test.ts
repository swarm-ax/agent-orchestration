import assert from "node:assert/strict";
import { test } from "node:test";

import { backlogPreferences, issueFields, itemConfig, priorityConfig } from "./config.ts";
import oracle from "./fixtures/scoring.json" with { type: "json" };
import { extractGithubStates } from "./forge-cache.ts";
import { UnsupportedBacklog } from "./identity.ts";
import { ranked, type ScoreItem } from "./score.ts";

void test("priority fields, local policy scope, invalid settings and rescaled weights", () => {
  assert.deepEqual(
    [...issueFields("Priority: P0\nPriority: bad\n\tREACH: skill\r\nRecurs: By-Design\nEffort: M")],
    [
      ["recurs", "by-design"],
      ["effort", "m"],
    ],
  );
  const global = priorityConfig();
  assert.deepEqual(global, {
    enabled: true,
    defaultReach: "repo",
    skillReach: 2,
    thresholds: { P0: 20, P1: 10, P2: 5 },
  });
  const local = priorityConfig("", '{"thresholds":{"P0":9}}');
  assert.equal(local.enabled, false);
  assert.equal(
    itemConfig("widget", "example/widget", "widget", "example/widget", local, global),
    local,
  );
  assert.equal(
    itemConfig("widget", "other/widget", "widget", "example/widget", local, global),
    global,
  );
  const selected = priorityConfig(
    "",
    '{"default_reach":"skill","skill_reach":4,"thresholds":{"P1":12}}',
  );
  assert.deepEqual(selected, {
    enabled: true,
    defaultReach: "skill",
    skillReach: 4,
    thresholds: { P0: 20, P1: 12, P2: 5 },
  });
  const assets = `preferences:
  backlog:
    weights: {recurrence: ${"1" + "0".repeat(200)}.0, severity: 0}
    half_life_days: 2.5
    blocking_window_days: true
    signal_dedup_hours: 0
    auto_signal_threshold: 5.0
  board: {forge_cache_ttl_seconds: 0, forge_batch_size: 7}
  priority: {skill_reach: 3.0}
`;
  assert.equal(priorityConfig(assets).enabled, oracle.invalidPriorityEnabled);
  assert.deepEqual(backlogPreferences(assets), oracle.configured);
  const invalid = "preferences: {backlog: {weights: {blocking: 99, extra: 1}}}";
  assert.deepEqual(backlogPreferences(invalid).weights, oracle.invalidWeights);
  const oversized = "preferences: {backlog: {auto_signal_threshold: 9007199254740992}}";
  assert.throws(() => backlogPreferences(oversized), UnsupportedBacklog);
});

function item(number: number, changes: Partial<ScoreItem> = {}): ScoreItem {
  return {
    ref: ["widget", number],
    scope: [],
    planReady: [],
    blocked: 0,
    owners: 0,
    repos: 0,
    threads: 0,
    reviews: [],
    dispatched: false,
    ownerHeld: false,
    staleState: "",
    escalation: 0,
    occurrences: 0,
    recurrence: 0,
    priority: 0,
    effort: 0,
    risk: 0,
    filedPriority: "",
    byDesign: false,
    structuralAdded: false,
    skillReach: 0,
    ...changes,
  };
}

void test("unknown project thresholds are projected out before issue ordering", () => {
  const config = priorityConfig("", '{"thresholds":{"P0":11,"P4":1}}');
  const items = [item(2, { recurrence: 10 }), item(3, { filedPriority: "P1" })];
  const result = ranked(items, backlogPreferences(), config, "widget");
  assert.equal(result.status, "ranked");
  assert.deepEqual(
    result.items.map(({ ref }) => ref[1]),
    [3, 2],
  );
});

void test("ranked retains Python tie order, applies structural evidence once and uses review baselines", () => {
  const config = priorityConfig();
  const prefs = backlogPreferences();
  const items = [
    item(10),
    item(2),
    item(3, {
      filedPriority: "P3",
      byDesign: true,
      occurrences: 1,
      recurrence: 0.125,
      blocked: 1,
      repos: 1,
      threads: 1,
      priority: 1,
      effort: 1,
      reviews: [
        [
          [0, 1, true, true],
          [0, 1, true, false],
          [0, 2, true, false],
          [0, 3, true, true],
        ],
      ],
      planReady: [false],
      skillReach: 2,
    }),
  ];
  const result = ranked(items, prefs, config, "widget");
  assert.equal(result.status, "ranked");
  assert.deepEqual(
    result.items.map(({ ref, score, levelScore, canDispatch, effectivePriority, reasons }) => ({
      issue: ref[1],
      score,
      levelScore,
      canDispatch,
      effectivePriority,
      reasons,
    })),
    oracle.ranked,
  );
  assert.equal(result.items[0]?.occurrences, 3);
  assert.equal(result.items[0].recurrence, 2.125);
  assert.equal(result.items[0].structuralAdded, true);
  assert.deepEqual(ranked(result.items, prefs, config, "widget"), result);
});

void test("fsum agrees with Python across half-even sums and a subnormal partial", () => {
  const config = { ...priorityConfig(), enabled: false };
  const vectors = [
    [2 ** 47, 0.015625, 0.015625],
    [1, 2 ** -53, Number.MIN_VALUE],
  ] as const;
  for (const [index, [recurrence, blocking, severity]] of vectors.entries()) {
    const result = ranked(
      [item(1, { recurrence, blocked: 1, priority: 1 })],
      { threshold: 2, weights: { recurrence: 1, blocking, severity, reach: 0 } },
      config,
      "widget",
    );
    assert.equal(result.status, "ranked");
    assert.equal(result.items[0]?.score, oracle.extremeScores[index]);
  }
});

void test("dispatch guards and configured severity precede ties only when enabled", () => {
  const config = priorityConfig();
  const prefs = backlogPreferences();
  const options: ScoreItem[] = [
    item(1, { filedPriority: "P1", staleState: "open" }),
    item(2, { recurrence: 2, dispatched: true }),
    item(3, { recurrence: 2, ownerHeld: true }),
    item(4, { recurrence: 2, planReady: [false, true] }),
  ];
  const result = ranked(options, prefs, config, "widget");
  assert.equal(result.status, "ranked");
  assert.deepEqual(
    result.items.map(({ ref, canDispatch, score }) => [ref[1], canDispatch, score]),
    [
      [1, false, 0],
      [2, false, 3],
      [3, false, 3],
      [4, true, 3],
    ],
  );
  const disabled = ranked(options, prefs, { ...config, enabled: false }, "widget");
  assert.equal(disabled.status, "ranked");
  assert.deepEqual(
    disabled.items.map(({ ref, score }) => [ref[1], score]),
    [
      [2, 6],
      [3, 6],
      [4, 6],
      [1, 0],
    ],
  );
  assert.deepEqual(ranked([item(1, { recurrence: 2 ** 49 })], prefs, config, "widget"), {
    status: "unsupported",
    reason: "score or decay outside supported range",
  });
});

void test("cache extracts only supported unambiguous fields from GraphQL nodes", () => {
  const nodes = {
    r7: {
      issueState: "OPEN",
      body: "Priority: P3\nReach: skill\nRecurs: by-design\nEffort: S\nsecret prose",
    },
  };
  const observations = extractGithubStates(nodes, [7]);
  assert.deepEqual(observations[7]?.priority_fields, {
    priority: "p3",
    reach: "skill",
    recurs: "by-design",
    effort: "s",
  });
  assert.equal(JSON.stringify(observations).includes("secret prose"), false);
  assert.deepEqual([...issueFields("Priority: P3\nPriority: P0")], []);
});

void test("partial policy thresholds inherit other custom asset thresholds", () => {
  const assets = "preferences:\n  priority: {thresholds: {P0: 30, P1: 15, P2: 5}}\n";
  const cfg = priorityConfig(assets, '{"thresholds":{"P2":4}}');
  assert.deepEqual(cfg.thresholds, { P0: 30, P1: 15, P2: 4 });
});
