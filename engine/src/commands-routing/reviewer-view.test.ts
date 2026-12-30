// The readings of `reviewer-view.ts` no sandboxed host reaches: the assets check refuses the input,
// or the shipped catalog has no such score.
import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PyFloat } from "../commands/landing/forge/py-json.ts";
import { requireDefaults, scores, spendsSpare, viewed } from "./reviewer-view.ts";
import { guarded, handled } from "./types.ts";

void test("a score keeps the int or float Python writes, once per rung", () => {
  const rated = [
    ["a", 57.5],
    ["b", 60],
    ["a", 1],
  ] as const;
  const found = scores(rated, join(tmpdir(), "no-such", "plans"));
  assert.deepEqual(
    [...found],
    [
      ["a", new Map([["capability", new PyFloat(57.5)]])],
      ["b", new Map([["capability", 60]])],
    ],
  );
});

const spends = (tier: string | undefined, approved?: unknown) => {
  const pool = new Map(tier === undefined ? [] : [["service_tier", tier]]);
  const preferences = new Map(approved === undefined ? [] : [["approved_fast", approved]]);
  let out: boolean | undefined;
  const run = guarded(() => {
    out = spendsSpare(new Map([["preferences", preferences as never]]), pool);
    return handled(0, []);
  });
  return run.kind === "defer" ? run.reason : out;
};

void test("a tier Python could grant defers, and one it may grant reports no spare", () => {
  assert.equal(spends(undefined), true);
  assert.equal(spends("default", ["codex"]), true);
  assert.equal(spends("fast"), "a fast service tier");
  assert.equal(spends("fast-when-approved"), false);
  assert.equal(spends("fast-when-approved", []), false);
  assert.equal(spends("fast-when-approved", ["codex"]), "a fast service tier");
  assert.equal(spends("fast-when-approved", 1), "a fast service tier");
  assert.equal(spends("ultrafast"), false);
});

void test("an alias two pools claim fails with a corrective action", () => {
  const claims = (id: string) =>
    new Map<string, string | string[]>([
      ["id", id],
      ["aliases", ["x"]],
    ]);
  assert.throws(
    () =>
      guarded(() => {
        viewed(new Map([["providers", [claims("a"), claims("b")]]]), []);
        return handled(0, []);
      }),
    {
      name: "TypeError",
      message:
        "reviewer selection: an ambiguous provider alias\naction: fix provider aliases in assets.yaml so each name identifies one pool",
    },
  );
});

// `loadSelectHost` refuses these first today; the ranking must not read past them if it widens.
void test("a preference the ranking does not read is left to Python", () => {
  for (const name of ["quota", "select", "selection", "below_tier"]) {
    const given = new Map([["preferences", new Map([[name, "set"]])]]);
    const call = { complexity: "standard", risk: "low", now: { ms: 0, offsetMinutes: 0 } };
    const run = guarded(() => {
      requireDefaults(given, new Map(), call);
      return handled(0, []);
    });
    assert.deepEqual(run, { kind: "defer", reason: `a ${name} preference` });
  }
});
