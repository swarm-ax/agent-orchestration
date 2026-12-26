import assert from "node:assert/strict";
import { test } from "node:test";

import { backlogPreferences, priorityConfig } from "./config.ts";
import { attributeBacklog } from "./evidence.ts";
import passes from "./fixtures/attribution-passes.json" with { type: "json" };
import oracle from "./fixtures/attribution.json" with { type: "json" };
import { decodeForgeCache } from "./forge-cache.ts";
import { UnsupportedBacklog } from "./identity.ts";
import { ranked } from "./score.ts";
import { backlogMicros } from "./timestamp.ts";

const now = backlogMicros(oracle.now) ?? 0;
const prefs = backlogPreferences(new Map());
const global = priorityConfig(new Map());
const cache = decodeForgeCache(new TextEncoder().encode(JSON.stringify(oracle.cache)), now, 1800);

for (const [index, expected] of oracle.cases.entries()) {
  void test(`Python basename collision order ${index + 1}`, () => {
    const entries = expected.rows.map((row, offset) => ({
      line: offset + 1,
      row,
      source: JSON.stringify(row),
    }));
    const result = attributeBacklog(entries, { repo: "widget", cache, now, prefs, global });
    assert.deepEqual([...result.missing.values()], expected.missing);
    const ranking = ranked(result.items, prefs, global, "widget");
    assert.equal(ranking.status, "ranked");
    assert.deepEqual(
      ranking.items.map((item) => ({
        key: item.ref,
        qualified: result.items.find((i) => i.ref === item.ref)?.qualified,
        occurrences: item.occurrences,
        score: item.score,
        decay: item.recurrence,
        reasons: item.reasons,
        dispatch: item.canDispatch,
      })),
      expected.ranked,
    );
  });
}

for (const expected of passes.cases) {
  void test(`Python five passes: ${expected.name}`, () => {
    const entries = expected.rows.map((row, offset) => ({
      line: offset + 1,
      row,
      source: JSON.stringify(row),
    }));
    const forge = decodeForgeCache(
      new TextEncoder().encode(JSON.stringify(passes.cache)),
      now,
      1800,
    );
    const result = attributeBacklog(entries, {
      repo: "widget",
      cache: forge,
      now,
      prefs,
      global,
      closed: expected.closed,
    });
    assert.deepEqual(
      result.items.map((item) => ({
        ref: item.ref,
        qualified: item.qualified,
        occurrences: item.occurrences,
        decay: item.recurrence,
        threads: [...item.seenThreads].sort(),
        repos: [...item.seenRepos].sort(),
        blocked: [...item.blockedContexts]
          .map((context) => JSON.parse(context) as [string, string])
          .sort(([a, b], [c, d]) => a.localeCompare(c) || b.localeCompare(d)),
        held: item.ownerHeld,
        dispatched: item.dispatched,
        escalation: item.escalation,
        effort: item.effort,
        risk: item.risk,
        priority: item.priority,
        skillReach: item.skillReach,
        reviews: item.reviews,
        signatures: [...item.signatures].sort(),
        stale: item.staleState,
      })),
      expected.items,
    );
    assert.deepEqual([...result.excluded.values()], expected.excluded);
    assert.deepEqual(
      [...result.signals].map(([sig, item]) => [sig, item.closedRef, item.occurrences]),
      expected.signals,
    );
  });
}

void test("numeric lexical ambiguity defers without a partial attribution result", () => {
  const source = `{"event":"filing","repo":"widget","issue":"#8","ref":"tracking","rows":[1.0],"ts":"${oracle.now}"}`;
  const row = {
    event: "filing",
    repo: "widget",
    issue: "#8",
    ref: "tracking",
    rows: [1],
    ts: oracle.now,
  };
  assert.throws(
    () =>
      attributeBacklog([{ line: 1, row, source }], { repo: "widget", cache, now, prefs, global }),
    UnsupportedBacklog,
  );
});
