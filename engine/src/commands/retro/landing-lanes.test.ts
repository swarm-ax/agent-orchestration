import assert from "node:assert/strict";
import test from "node:test";

import { riskPathMatcher } from "../review/risk-paths.ts";
import {
  classifyLandingChanges,
  parseRetroLand,
  parseRetroLanes,
  retroVerification,
} from "./landing-lanes.ts";

void test("parseRetroLanes validates JSON shape, duplicates, lane names, and safe globs", () => {
  const rules = parseRetroLanes('{"default": "direct", "src/**": "owner-decision"}');
  assert.ok(rules !== undefined);
  assert.equal(rules.get("default"), "direct");
  assert.equal(rules.get("src/**"), "owner-decision");

  assert.equal(parseRetroLanes('{"default": "fast"}'), undefined);
  assert.equal(parseRetroLanes('{"default": "direct", "default": "reviewed-pr"}'), undefined);
  assert.equal(parseRetroLanes('{"/abs/**": "direct"}'), undefined);
  assert.equal(parseRetroLanes('{"source:foo.ts": "direct"}'), undefined);
  assert.equal(parseRetroLanes('["direct"]'), undefined);
  assert.equal(parseRetroLanes("{not-json"), undefined);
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
