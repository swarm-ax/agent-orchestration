import assert from "node:assert/strict";
import { test } from "node:test";

import { sameLandingAssets, sameLandingPolicy } from "./forge/effect-guard.ts";

const PLAIN = "providers:\n  claude:\n    status: ok\n";
const STAMP = "updated: 2026-12-29T07:12:24-05:00";
const POLICY = "preferences:\n  review:\n    max_rounds: 2\n";

void test("only metadata that landing never reads may change under a decision", () => {
  const cases: [string, string, string, boolean][] = [
    ["added updated line", POLICY, `updated: 2026-12-25\n${POLICY}`, true],
    ["changed updated line", `updated: 1\n${POLICY}`, `updated: 2026-12-25\n${POLICY}`, true],
    ["changed policy", POLICY, POLICY.replace("2", "3"), false],
    ["int to float", POLICY, POLICY.replace("2", "2.0"), false],
    ["metadata hides a float", POLICY, `updated: 1\n${POLICY.replace("2", "2.0")}`, false],
    ["unparseable text", POLICY, "preferences: [", false],
  ];
  for (const [label, decided, now, same] of cases)
    assert.equal(sameLandingAssets(decided, now), same, label);
});

void test("assets without numbers hold on every change but the updated header", () => {
  const followup = "followups:\n  - {kind: preferred-review, ref: task-7, needs: beta/T2}\n";
  const cases: [string, string, string, boolean][] = [
    ["blocking followup", PLAIN, PLAIN + followup, false],
    ["null key", PLAIN, `${PLAIN}harnesses:\n`, false],
    ["new comment", PLAIN, `${PLAIN}# note\n`, false],
    ["new stamp", `updated: 2026-12-25\n${PLAIN}`, `${STAMP}\n${PLAIN}`, true],
    ["added stamp", PLAIN, `${STAMP}\n${PLAIN}`, true],
    ["quoted stamp", PLAIN, `updated: "2026-12-29T00:00:00Z"\n${PLAIN}`, true],
    ["stamp plus followup", PLAIN, `${STAMP}\n${PLAIN}${followup}`, false],
  ];
  for (const [label, decided, now, same] of cases)
    assert.equal(sameLandingAssets(decided, now), same, label);
});

void test("an updated line outside the plain header is compared as text", () => {
  const cases: [string, string, string][] = [
    ["flow mapping", "preferences: {\nupdated: 2\n}\n", "2.0"],
    ["flow mapping with a sibling", "preferences: {\nupdated: 2,\nx: 1\n}\n", "2.0"],
    ["block scalar", "followups: |\nupdated: 2\n", "3"],
    ["quoted scalar", 'followups: "\nupdated: 2\n"\n', "3"],
    ["line break inside a comment", "# note\rpreferences: {\nupdated: 2\n}\n", "2.0"],
    ["value that opens a mapping", "version: 1\nupdated: 2\n", "{"],
    ["repeated key", "updated: 1\nupdated: 2\n", "{"],
  ];
  for (const [label, decided, value] of cases)
    assert.equal(
      sameLandingAssets(decided, decided.replace("updated: 2", `updated: ${value}`)),
      false,
      label,
    );
});

void test("the header may carry comments, a version and a commented stamp", () => {
  const header = "# Personal quota\n\nversion: 1\n";
  const [decided, now] = ["updated: 2026-12-25 # by hand", STAMP].map(
    (stamp) => `${header}${stamp}\n${POLICY}`,
  );
  assert.equal(sameLandingAssets(decided ?? "", now ?? ""), true);
});

void test("the final policy comparison preserves number types in their original slots", () => {
  const source = "version: 1\nvalues: [2, 2.0, {weight: 0.0}, 9007199254740993]\n";
  assert.ok(sameLandingPolicy(source, source + "followups: [3]\n"));
  assert.ok(sameLandingPolicy(source, source.replace("2.0", "2.00")));
  for (const [from, to] of [
    ["2, 2.0", "2.0, 2"],
    ["0.0", "-0.0"],
    ["993", "992"],
    ["1", "1.0"],
  ] as const)
    assert.equal(sameLandingPolicy(source, source.replace(from, to)), false);
});
