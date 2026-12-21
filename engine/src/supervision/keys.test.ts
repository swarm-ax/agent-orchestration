// Review round 1 counterexamples: Object.prototype keys, Python timestamp forms, grouping.
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  consultsLocal,
  evaluate,
  parseTickSources,
  tickSources,
  type EvaluatorInput,
} from "./entry.ts";
import { parseInstant } from "./text.ts";

const REPAIR = "set preferences.tick.sources to llm, local, auto, or a list of llm and local";

void test("F1: tick.sources names that are Object.prototype members keep the llm default", () => {
  for (const name of ["toString", "constructor", "valueOf", "hasOwnProperty", "__proto__"]) {
    const parsed = parseTickSources(name);
    assert.deepEqual(parsed, { sources: ["llm"], note: REPAIR }, name);
    assert.equal(consultsLocal(parsed), false, name);
    const assets = parseYaml(`preferences:\n  tick:\n    sources: ${name}\n`) as YamlMap;
    assert.deepEqual(tickSources(assets), { sources: ["llm"], note: REPAIR }, name);
  }
});

function base(): EvaluatorInput {
  return {
    now: "2026-11-20T21:00:00Z",
    day: "2026-11-20",
    stall: { minutes: 60, byWorkType: {} },
    threads: [],
    plans: [],
  };
}

void test("F2: a work type named after an Object.prototype member uses the default stall limit", () => {
  const result = evaluate({
    ...base(),
    plans: [
      {
        slug: "p",
        owner: "o",
        items: [{ id: "i", state: "in progress", needs: false, threads: ["w"] }],
      },
    ],
    threads: [
      {
        id: "w",
        status: "idle",
        last_run_outcome: "unknown",
        last_activity_at: "2026-11-20T19:00:00Z",
        work_type: "constructor",
      },
    ],
  });
  assert.equal(result.observations[0]?.classification, "stalled");
  assert.equal(result.observations[0]?.stall_minutes, 60);
});

void test("F2: thread IDs named after Object.prototype members keep their observation", () => {
  for (const tid of ["constructor", "toString", "__proto__"]) {
    const result = evaluate({
      ...base(),
      plans: [
        {
          slug: "p",
          owner: "o",
          items: [
            { id: "i", state: "in progress", needs: false, threads: [tid], thread_harnesses: {} },
          ],
        },
      ],
      threads: [
        {
          id: tid,
          status: "idle",
          last_run_outcome: "failed",
          last_activity_at: "2026-11-20T19:00:00Z",
        },
      ],
      listing: { coverage: "open", harness: "t3" },
    });
    assert.equal(result.observations[0]?.classification, "failed", tid);
    assert.equal(result.observations[0]?.harness, "t3", tid);
  }
});

void test("F3: Python timestamp forms the reviewer named", () => {
  assert.equal(
    parseInstant("2026-11-20T19:00:00.123456789Z")?.iso,
    "2026-11-20T19:00:00.123456+00:00",
  );
  assert.equal(parseInstant("2026-11-20T19:00:00+0000")?.iso, "2026-11-20T19:00:00+00:00");
  assert.equal(parseInstant("2026-11-20T19:00:00+25:00"), undefined);
  assert.equal(parseInstant("2026-11-20T19:00:00z"), undefined);
  assert.equal(parseInstant("2026-11-20t19:00:00Z")?.iso, "2026-11-20T19:00:00+00:00");
  assert.equal(parseInstant("2026-11-20 19:00:00Z")?.offset, true);
  assert.equal(parseInstant("2026-11-20T19:00:00")?.offset, false);
});

void test("F4: many assignments of one thread group into one block in input order", () => {
  const items = Array.from({ length: 2000 }, (_, index) => ({
    id: `i-${index}`,
    state: "in progress",
    needs: false,
    threads: ["w"],
  }));
  const result = evaluate({
    ...base(),
    plans: [{ slug: "p", owner: "o", items, holds: ["hold one", "hold two"] }],
    threads: [
      {
        id: "w",
        status: "idle",
        last_run_outcome: "failed",
        last_activity_at: "2026-11-20T19:00:00Z",
      },
    ],
  });
  assert.equal(result.selected.length, 1);
  assert.deepEqual(
    result.selected[0]?.assignments.map((row) => row.item),
    items.map((item) => item.id),
  );
  assert.deepEqual(result.decisions, ["hold one", "hold two", "route the listed blocks"]);
});
