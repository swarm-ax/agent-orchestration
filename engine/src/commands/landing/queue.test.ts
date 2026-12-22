// The merge-queue rows of cases.md (L4.5-L4.12) with their exact Python texts.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { LandingError, queueEnabled } from "./entry.ts";
import type { ForgeRange, LandArgs, QueueInput } from "./entry.ts";

const base: LandArgs = { ref: "PR-1", risk: "low", repo: "/work", _repo_spelling: "." };
const STATE: ForgeRange = {
  repo: "github.com/o/r",
  target: "github.com/o/r#12",
  base: "c".repeat(40),
  base_ref: "main",
  head: "a".repeat(40),
};
const mode = (value: YamlValue): YamlMap =>
  new Map([["preferences", new Map([["landing", new Map([["merge_queue", value]])]])]]);

function input(overrides: Partial<QueueInput>, detection: boolean | null = true): QueueInput {
  return {
    a: base,
    replay: base,
    assets: new Map(),
    policy: {},
    prepared: { item: { repo: STATE.repo, itemId: "12" }, state: STATE },
    adapter: {
      read: () => assert.fail("read"),
      queue: () => detection,
      queueRecovery: (_item, branch) => `gh api graphql -f branch=${branch}`,
    },
    emit: () => assert.fail("emit"),
    ...overrides,
  };
}

const outcome = (value: QueueInput): unknown => {
  try {
    return queueEnabled(value);
  } catch (error) {
    assert.ok(error instanceof LandingError);
    return error.recovery === undefined ? error.message : [error.message, error.recovery];
  }
};

void test("L4.5-L4.12 choose the merge queue", () => {
  const github = { ...base, adapter: "github" };
  const queued = {
    prepared: { item: { repo: STATE.repo, itemId: "12" }, state: { ...STATE, merge_queue: true } },
  };
  for (const value of [null, "bogus", true])
    assert.equal(
      outcome(input({ assets: mode(value) })),
      "set preferences.landing.merge_queue to auto, off or required in assets.yaml",
    );
  assert.equal(outcome(input({ policy: { "Merge-queue": "on" } })), true);
  assert.equal(outcome(input({ policy: { "Merge-queue": "off" }, ...queued })), false);
  assert.equal(
    outcome(input({ a: github, policy: { "Merge-queue": "on" } }, false)),
    "verify the GitHub queue for the target branch and retry orch.py land-check --ref PR-1 --risk low --repo .",
  );
  assert.equal(outcome(input(queued)), true);
  assert.equal(outcome(input({ ...queued, assets: mode("off") })), false);
  assert.equal(outcome(input({ a: github })), true);
  assert.equal(
    outcome(input({ assets: mode("required") })),
    "confirm the queue with --adapter and --target or set preferences.landing.merge_queue to auto",
  );
  assert.equal(
    outcome(input({ a: { ...github, operation: "queue" } }, false)),
    "queue disabled or unavailable; rerun land-check with --operation merge",
  );
  assert.equal(outcome(input({ a: { ...base, operation: "queue" } })), false);
  assert.deepEqual(outcome(input({ a: { ...github, operation: "merge" } }, null)), [
    "verify GitHub queue availability before landing",
    "gh api graphql -f branch=main",
  ]);
  const printed: string[] = [];
  const unavailable = { ...github, write_receipt: "", receipt: "r.json", operation: "queue" };
  assert.equal(
    outcome(input({ a: unavailable, emit: (line) => printed.push(line) }, null)),
    "queue disabled or unavailable; rerun land-check with --operation merge",
  );
  assert.deepEqual(printed, [
    "warning: GitHub queue detection unavailable. Retry detection with orch.py land-check --write-receipt r.json --ref PR-1 --risk low --repo .",
  ]);
});
