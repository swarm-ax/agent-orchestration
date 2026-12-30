import assert from "node:assert/strict";
import test from "node:test";

import { riskPathMatcher } from "../review/risk-paths.ts";
import { guarded, handled } from "../shared/result.ts";
import { assertRefused } from "./harness.process.test.ts";
import {
  classifyLandingChanges,
  isValidHighRiskField,
  parseRetroLand,
  parseRetroLanes,
  retroRiskMatcher,
  retroVerification,
} from "./landing-lanes.ts";

void test("parseRetroLanes validates JSON shape, duplicates, lane names, and safe globs", () => {
  const rules = parseRetroLanes(
    '{"default": "direct", "src/[ab]/**": "owner-decision", "./docs/**": "direct"}',
  );
  assert.ok(rules !== undefined);
  assert.equal(rules.get("default"), "direct");
  assert.equal(rules.get("src/[ab]/**"), "owner-decision");
  assert.equal(rules.get("./docs/**"), "direct");

  assert.equal(parseRetroLanes('{"default": "fast"}'), undefined);
  assert.equal(parseRetroLanes('{"default": "direct", "default": "reviewed-pr"}'), undefined);
  assert.equal(parseRetroLanes('{"/abs/**": "direct"}'), undefined);
  assert.equal(parseRetroLanes('{"source:foo.ts": "direct"}'), undefined);
  assert.equal(parseRetroLanes('{"a;b": "direct"}'), undefined);
  assert.equal(parseRetroLanes('["direct"]'), undefined);
  assert.equal(parseRetroLanes("{not-json"), undefined);
});

void test("isValidHighRiskField rejects invalid grammar (F2)", () => {
  assert.equal(isValidHighRiskField("src/auth/**"), true);
  assert.equal(isValidHighRiskField("src/[ab]/**; source:docs/a.md; class:auto-activating"), true);
  assert.equal(isValidHighRiskField("auth code, payments"), false);
  assert.equal(isValidHighRiskField("/src/auth/**"), false);
  assert.equal(isValidHighRiskField("src/{auth,pay}/**"), false);
  assert.equal(isValidHighRiskField("src/../auth/**"), false);
  assert.equal(isValidHighRiskField("src/***"), false);
  assert.equal(isValidHighRiskField("foo:bar"), false);
  assert.equal(isValidHighRiskField("src/[]"), false);
});

void test("retroRiskMatcher rejects invalid auto_activating_exclude lists (F7)", () => {
  const fields = new Map([
    ["High risk", "class:auto-activating"],
    ["Review-options", JSON.stringify({ auto_activating_exclude: ["./.github/**", ".github/**"] })],
  ]);
  const matcher = retroRiskMatcher(fields);
  assert.ok(matcher !== undefined);
  assert.equal(matcher(".github/workflows/ci.yml", false), true);
});

void test("retroRiskMatcher preserves semicolons inside [...] and (...) (R2-1)", () => {
  const bracket = retroRiskMatcher(new Map([["High risk", "src/[a;b]/**"]]));
  assert.ok(bracket !== undefined);
  assert.equal(bracket("src/a/x.ts", false), true);
  assert.equal(bracket("src/b/x.ts", false), true);
  assert.equal(bracket("src/c/x.ts", false), false);
  assert.equal(bracket("b]/x", false), false);

  const paren = retroRiskMatcher(new Map([["High risk", "src/(a;b)/**"]]));
  assert.ok(paren !== undefined);
  assert.equal(paren("src/(a;b)/x", false), true);
  assert.equal(paren("b)/x", false), false);
});

void test("retroRiskMatcher refuses invalid Review-options alongside auto_activating_exclude", () => {
  for (const key of ["post_cap_fix_review", "cross_family_high_risk"]) {
    const fields = new Map([
      ["High risk", "class:auto-activating"],
      [
        "Review-options",
        JSON.stringify({ auto_activating_exclude: [".github/**"], [key]: "bogus" }),
      ],
    ]);
    assertRefused(
      guarded(() => {
        retroRiskMatcher(fields);
        return handled(0, []);
      }),
      key,
    );
  }
});

void test("retroRiskMatcher keeps valid exclusions alongside known and unknown options", () => {
  const fields = new Map([
    ["High risk", "class:auto-activating"],
    [
      "Review-options",
      JSON.stringify({
        auto_activating_exclude: [".github/**"],
        post_cap_fix_review: "once",
        future_unknown_opt: "bogus",
      }),
    ],
  ]);
  const mixed = retroRiskMatcher(fields);
  assert.ok(mixed !== undefined);
  assert.equal(mixed(".github/workflows/ci.yml", false), false);

  fields.set("High risk", "src/**");
  fields.set(
    "Review-options",
    JSON.stringify({
      auto_activating_exclude: [".github/**"],
      post_cap_fix_review: "bogus",
    }),
  );
  const noAuto = retroRiskMatcher(fields);
  assert.ok(noAuto !== undefined);
  assert.equal(noAuto("src/a.ts", false), true);
});

void test("parseRetroLand unwraps outer backticks and validates shell command", () => {
  assert.equal(parseRetroLand("required-checks"), "required-checks");
  assert.equal(parseRetroLand("`make land PR=1`"), "make land PR=1");
  assert.equal(parseRetroLand("`  npm test  `"), "npm test");
  assert.equal(parseRetroLand(""), undefined);
  assert.equal(parseRetroLand("`unclosed"), undefined);
  assert.equal(parseRetroLand("a`b`c"), undefined);
});

void test("classifyLandingChanges applies globs, gitlinks, and High risk", () => {
  const rules = parseRetroLanes(
    '{"default": "direct", "docs/**": "direct", "core/**": "owner-decision"}',
  );
  assert.ok(rules !== undefined);
  const risk = riskPathMatcher({ rules: [{ kind: "glob", value: "src/auth/**" }] });

  assert.equal(
    classifyLandingChanges(rules, "reviewed-pr", risk, [{ path: "docs/a.md", gitlink: false }]),
    "direct",
  );
  assert.equal(
    classifyLandingChanges(rules, "reviewed-pr", risk, [
      { path: "src/auth/token.ts", gitlink: false },
    ]),
    "reviewed-pr",
  );
  assert.equal(
    classifyLandingChanges(rules, "reviewed-pr", risk, [
      { path: "core/engine.ts", gitlink: false },
    ]),
    "owner-decision",
  );
  assert.equal(
    classifyLandingChanges(rules, "reviewed-pr", undefined, [{ path: "core", gitlink: true }]),
    "owner-decision",
  );

  // F1: matching lower-tier glob overrides higher-tier default.
  const lower = parseRetroLanes('{"default": "reviewed-pr", "docs/**": "direct"}');
  assert.ok(lower !== undefined);
  assert.equal(
    classifyLandingChanges(lower, "reviewed-pr", undefined, [
      { path: "docs/a.md", gitlink: false },
    ]),
    "direct",
  );
  assert.equal(
    classifyLandingChanges(lower, "reviewed-pr", undefined, [
      { path: "docs/a.md", gitlink: false },
      { path: "other/b.ts", gitlink: false },
    ]),
    "reviewed-pr",
  );
  assert.equal(
    classifyLandingChanges(lower, "reviewed-pr", undefined, [{ path: "docs", gitlink: true }]),
    "reviewed-pr",
  );
});

void test("retroVerification matches required-checks and custom command forms", () => {
  const base = "a".repeat(40);
  const head = "b".repeat(40);
  assert.equal(
    retroVerification("make land", base, head, undefined),
    "run `make land` on this final revision before landing",
  );
  const req = retroVerification("required-checks", base, head, "/repo");
  assert.ok(
    req.includes(
      `land-check --ref '<ref>' --risk '<risk>' --base ${base} --head ${head} --repo /repo`,
    ),
  );
  assert.ok(req.includes("--adapter '<adapter>' --target '<target>' --operation merge"));
});
