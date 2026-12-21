import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import {
  consultsLocal,
  evaluate,
  parseTickSources,
  supervise,
  tickSources,
  type ConversationRow,
  type EvaluatorInput,
} from "./entry.ts";
import { parseInstant, pyDumps, shellQuote } from "./text.ts";

const NOW = "2026-11-20T21:00:00Z";

function finished(id: string): ConversationRow {
  return {
    id,
    status: "idle",
    last_run_outcome: "completed",
    last_activity_at: "2026-11-20T20:55:00Z",
  };
}

function input(
  threads: ConversationRow[],
  owner: string | null = "owner-a",
  only?: "self",
): EvaluatorInput {
  const items = [
    { id: "self", state: "in progress", needs: false, threads: ["owner-a"] },
    { id: "child", state: "in progress", needs: false, threads: ["worker-1"] },
  ];
  return {
    now: NOW,
    day: "2026-11-20",
    stall: { minutes: 60 },
    threads,
    plans: [{ slug: "sample", owner, items: only ? items.slice(0, 1) : items }],
  };
}

void test("#498: the plan owner's own finished thread asks to reconcile, not to collect a child result", () => {
  const result = evaluate(input([finished("owner-a"), finished("worker-1")]));
  const kinds = Object.fromEntries(
    result.observations.map((row) => [row.item, row.classification]),
  );
  assert.deepEqual(kinds, { self: "self-assigned", child: "finished-unreported" });
  assert.deepEqual(result.decisions, [
    "route the listed blocks",
    "reconcile sample/self with its next milestone; no child result to collect",
  ]);
  assert.ok(result.wake);
});

void test("#498: a self-assigned item alone wakes once a day with only the reconcile action", () => {
  const only = input([finished("owner-a")], "owner-a", "self");
  const first = evaluate(only);
  assert.deepEqual(first.decisions, [
    "reconcile sample/self with its next milestone; no child result to collect",
  ]);
  assert.deepEqual(first.days, { '["owner-a", "owner-a"]': "2026-11-20" });
  const again = evaluate({ ...only, claimed: first.days, now: "2026-11-20T21:05:00Z" });
  assert.equal(again.wake, false);
  assert.deepEqual(again.decisions, []);
});

void test("#498: genuine abandoned-child warnings stay when the plan has another or no owner", () => {
  for (const owner of ["owner-b", null]) {
    const result = evaluate(input([finished("owner-a")], owner));
    const self = result.observations.find((row) => row.item === "self");
    assert.equal(self?.classification, "finished-unreported", String(owner));
    assert.deepEqual(result.decisions.slice(0, 1), ["route the listed blocks"]);
  }
  const failed = evaluate(input([{ ...finished("owner-a"), last_run_outcome: "failed" }]));
  assert.equal(failed.observations[0]?.classification, "failed");
});

void test("tick.sources defaults to llm and consults the evaluator only with local", () => {
  const cases: [string, string[], boolean][] = [
    ["preferences: {}", ["llm"], false],
    ["preferences:\n  tick:\n    sources: llm", ["llm"], false],
    ["preferences:\n  tick:\n    sources: local", ["local"], true],
    ["preferences:\n  tick:\n    sources: auto", ["local", "llm"], true],
    ["preferences:\n  tick:\n    sources: [llm, local, llm]", ["llm", "local"], true],
  ];
  for (const [yaml, sources, local] of cases) {
    const parsed = tickSources(parseYaml(yaml) as YamlMap);
    assert.deepEqual(parsed, { sources }, yaml);
    assert.equal(consultsLocal(parsed), local, yaml);
  }
  for (const bad of ["fast", [], ["llm", "hooks"], 3]) {
    const parsed = parseTickSources(bad);
    assert.deepEqual(parsed.sources, ["llm"]);
    assert.equal(parsed.note?.includes("preferences.tick.sources"), true);
  }
});

void test("supervise skips the evaluator under llm and flags the LLM fallback under auto", () => {
  const unlisted = input([finished("owner-a")]);
  assert.equal(supervise(unlisted, parseTickSources("llm")), undefined);
  const local = supervise(unlisted, parseTickSources("local"));
  const auto = supervise(unlisted, parseTickSources("auto"));
  assert.equal(local?.llmFallback, false);
  assert.equal(auto?.llmFallback, true);
  const complete = supervise(
    input([finished("owner-a"), finished("worker-1")]),
    parseTickSources("auto"),
  );
  assert.equal(complete?.llmFallback, false);
});

void test("Python text helpers", () => {
  assert.equal(parseInstant("2026-11-21T08:30:00Z")?.iso, "2026-11-21T08:30:00+00:00");
  assert.equal(
    parseInstant("2026-11-21T08:30:00.5-05:30")?.iso,
    "2026-11-21T08:30:00.500000-05:30",
  );
  assert.equal(parseInstant("2026-11-21 08:30")?.iso, "2026-11-21T08:30:00+00:00");
  for (const bad of ["2026-02-30T00:00:00Z", "2026-13-01T00:00:00Z", "yesterday", null]) {
    assert.equal(parseInstant(bad), undefined, String(bad));
  }
  assert.equal(
    (parseInstant("2026-11-21T01:00:00+01:00")?.micros ?? 0) -
      (parseInstant("2026-11-21T00:00:00Z")?.micros ?? 0),
    0,
  );
  assert.equal(pyDumps([["plan"], "tëst", null]), '[["plan"], "t\\u00ebst", null]');
  assert.equal(shellQuote("it's"), `'it'"'"'s'`);
  assert.equal(shellQuote("a-b/c:1"), "a-b/c:1");
  assert.equal(shellQuote(""), "''");
});
