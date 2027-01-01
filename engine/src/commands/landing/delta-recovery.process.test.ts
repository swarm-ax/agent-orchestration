import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { test } from "node:test";

import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

const policy = '- Review-options: {"max_rounds":20,"chain_automatic_merges":false}\n';
// Base already passes changed, otherwise defers with cross-base delta. A contained finding requires a full review.
// A patch equivalent to a predecessor keeps its own recovery range.
// A changed patch can pass. No hold may publish a receipt.
for (const [kind, code] of [
  ["contained", 3],
  ["equivalent", 3],
  ["grouped", 3],
  ["changed", 0],
  ["early", 0],
  ["blocked", 3],
] as const)
  void test("cross-base recovery " + kind, (t) => {
    const fx = setup(t, policy);
    const { git, base, head, commit } = fx;
    const old = commit("old");
    git("checkout", "-q", "--detach", base);
    const up = commit("up");
    git("cherry-pick", head, old);
    const prior = kind === "changed" ? commit("corrected") : git("rev-parse", "HEAD");
    const inner = commit("inner");
    const tip = commit("tip");
    const first = cleanRow(ref, up, prior, "start");
    const innerRange = kind === "contained" || kind === "early";
    const bad = {
      ...cleanRow(ref, innerRange ? prior : base, innerRange ? inner : old, "bad"),
      ...findings,
    };
    const last = {
      ...cleanRow(ref, up, tip, "last"),
      delta_from: prior,
      ...(kind === "blocked" ? findings : {}),
    };
    const rows = kind === "early" ? [bad, first, last] : [first, bad, last];
    if (kind === "grouped") rows.splice(2, 0, { ...bad, run_id: "another" });
    const { actual, py, saved, expected } = fx.run(rows, up);
    assert.equal(py.exitCode, code, py.stdout);
    assert.equal(py.stdout.includes("review findings: bad"), code === 3, py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    assert.deepEqual(saved, expected);
  });

// Base defers with cross-base delta. Only an independent full
// review can supersede the late contained finding. The enclosing author is
// used only when the intermediate range has no receipt of its own.
for (const [kind, held] of [
  ["independent", false],
  ["unidentified", true],
  ["enclosing", true],
  ["own receipt", false],
  ["author", true],
] as const)
  void test("scoped full review " + kind, (t) => {
    const fx = setup(t, policy);
    const { base, head, commit } = fx;
    const prior = commit("prior");
    const tip = commit("tip");
    const path = fx.repo + "/../catalog.yaml";
    writeFileSync(
      path,
      "models:\n  - { id: alpha, family: a, provider: pool-a, rating: 30 }\n  - { id: beta, family: b, provider: pool-b, rating: 52 }\n",
    );
    fx.args.push("--catalog", path);
    const scope = {
      event: "implementation",
      repo: "demo",
      ref,
      base,
      role: "implementer",
      model: "alpha",
      family: "a",
      effort: "high",
      provider: "pool-a",
    };
    const review = {
      role: "reviewer",
      model: "beta",
      provider: "pool-b",
      effort: "high",
      family: "b",
      implementer: "alpha",
      author_family: "a",
    };
    const rows = [
      ...(kind === "enclosing" || kind === "own receipt"
        ? [{ ...scope, head: tip, model: "other" }]
        : []),
      ...(kind === "enclosing" ? [] : [{ ...scope, head: prior }]),
      { ...cleanRow(ref, base, head, "start") },
      { ...cleanRow(ref, base, tip, "last"), ...review, delta_from: head },
      { ...cleanRow(ref, head, prior, "bad"), ...findings },
      {
        ...cleanRow(ref, base, prior, "full"),
        ...(kind === "unidentified" ? {} : review),
        ...(kind === "author" ? { role: "implementer" } : {}),
      },
    ];
    const { actual, py, saved, expected } = fx.run(rows);
    assert.equal(py.stdout.includes("review findings: bad"), held, py.stdout);
    assert.equal(py.exitCode, held ? 3 : 0, py.stdout);
    assert.deepEqual(actual, { status: "handled", ...py });
    assert.deepEqual(saved, expected);
  });
