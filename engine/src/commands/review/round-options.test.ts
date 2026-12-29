// Autonomous unit tests for `round-options.ts` (`post_cap_fix_review` validation & precedence).
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { Defer } from "./report-text.ts";
import { REVIEW_OPTION_CHECKS, reviewOptions } from "./round-options.ts";
import { reviewOptionsField } from "./round-policy.ts";

function roundAssets(text: string) {
  const parsed = parseYaml(text);
  const map = parsed instanceof Map ? parsed : (new Map() as YamlMap);
  return { map, text, harness: null };
}

void test("post_cap_fix_review only accepts the exact strings 'once' and 'never'", () => {
  const check = REVIEW_OPTION_CHECKS.post_cap_fix_review;
  assert.ok(check !== undefined);
  const values: unknown[] = [
    null,
    true,
    false,
    0,
    1,
    {},
    [],
    "Once",
    "never ",
    " once",
    "",
    "always",
    "once",
    "never",
  ];
  for (const value of values) {
    const valid = value === "once" || value === "never";
    const parsed = reviewOptionsField(JSON.stringify({ post_cap_fix_review: value }));
    assert.equal(parsed !== null, valid, `reviewOptionsField(${JSON.stringify(value)})`);
    assert.equal(check(value), valid, JSON.stringify(value));
  }
  assert.equal(reviewOptionsField('{"post_cap_fix_review": "always"}'), null);
  assert.deepEqual(reviewOptionsField('{"post_cap_fix_review": "once"}'), {
    post_cap_fix_review: "once",
  });
  assert.deepEqual(reviewOptionsField('{"post_cap_fix_review": "never"}'), {
    post_cap_fix_review: "never",
  });
});

void test("post_cap_fix_review precedence: policy overrides assets preference, default is 'never'", () => {
  assert.equal(reviewOptions(roundAssets("{}"), {}).post_cap_fix_review, "never");
  for (const preference of ["never", "once"] as const) {
    const assets = roundAssets(`preferences:\n  review:\n    post_cap_fix_review: ${preference}\n`);
    assert.equal(reviewOptions(assets, {}).post_cap_fix_review, preference);
    for (const override of ["never", "once"] as const) {
      const policy = { "Review-options": { post_cap_fix_review: override } };
      assert.equal(reviewOptions(assets, policy).post_cap_fix_review, override);
    }
  }
});

void test("review counts distinguish integers from decimals and quoted digits", () => {
  for (const [spelling, rounds, passes] of [
    ["007", 7, 7],
    ["５", 5, 5],
    ["'５'", 3, 2],
    ["4.0", 3, 2],
    ["4 # was 4.0", 4, 4],
  ] as const) {
    const assets = roundAssets(
      `preferences:\n  review:\n    max_rounds: ${spelling}\n    max_self_passes: ${spelling}\n`,
    );
    const options = reviewOptions(assets, {});
    assert.equal(options.max_rounds, rounds);
    assert.equal(options.max_self_passes, passes);
  }
});

void test("max_self_passes reads negative integer zero as Python zero", () => {
  const assets = roundAssets("preferences:\n  review:\n    max_self_passes: -0\n");
  assert.ok(Object.is(reviewOptions(assets, {}).max_self_passes, 0));
});

void test("auto_activating_exclude defers when Unicode versions disagree on printability", () => {
  const raw = JSON.stringify({ auto_activating_exclude: ["a\u088fb"] });
  assert.throws(() => reviewOptionsField(raw), Defer);
});
