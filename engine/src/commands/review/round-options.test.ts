// Autonomous unit tests for `round-options.ts` (`post_cap_fix_review` validation & precedence).
import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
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
