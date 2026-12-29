// The pre-filter may skip only rows no landing check can act on; anything in doubt stays (#618).
import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanRef } from "../../projection/clean-ref.ts";
import type { LandingPolicy } from "./entry.ts";
import { foreignRows } from "./foreign-row.ts";
import { pyJsonLoads, type PyObject } from "./forge/entry.ts";

const base = "a".repeat(40);
const head = "b".repeat(40);
const target = "github.com/org/demo#17";
const policy = {
  ref: target,
  repo: "demo",
  names: new Set(["demo"]),
  aliases: new Map([["old-demo", "demo"]]),
  legacyItem: null,
} as unknown as LandingPolicy;
const args = { base, head, ref: target };

const row = (value: object): PyObject => pyJsonLoads(JSON.stringify(value), false) as PyObject;
const review = (ref: unknown, extra: object = {}) =>
  row({ event: "review-round", repo: "demo", ref, ...extra });
const skips = (value: PyObject) => foreignRows(args, policy, [])(value);

void test("rows of other items are skipped", () => {
  for (const other of [
    "#9999",
    "PR-9999",
    "demo#9999",
    "github.com/org/demo#9999",
    "github.com-org-demo#9999",
    "https:-github.com-org-demo-pull-9999",
    "#117",
  ])
    assert.equal(skips(review(other)), true, other);
  assert.equal(skips(review("#9999", { ref_identity: { item_id: "9999" } })), true);
  assert.equal(skips(review("#9999", { repo: "elsewhere" })), true);
});

void test("any spelling or witness of the target stays", () => {
  for (const same of [
    "#17",
    "PR-17",
    "17",
    target,
    "GitHub.com/Org/Demo#17",
    "https://github.com/org/demo/pull/17",
    "github.com-org-demo#17",
    "https:-github.com-org-demo-pull-17",
    "demo#17",
    "#9999%",
    "my-plan",
    "https://github.com/org/demo/pull/9999",
  ])
    assert.equal(skips(review(same)), false, same);
  for (const [name, value] of [
    ["identity item", { ref_identity: { item_id: "17" } }],
    ["numeric identity item", { ref_identity: { item_id: 17 } }],
    ["identity claim", { ref_identity: { claim: "org/demo#17" } }],
    ["unreadable identity", { ref_identity: "x" }],
    ["linked issues", { linked_issues: [target] }],
    ["parent row", { parent_row_id: "p" }],
    ["amendment", { amends: "p" }],
    ["target base", { base }],
    ["no repo and a complex ref", { repo: null, ref: "org/demo#9999" }],
  ] as const)
    assert.equal(skips(review("#9999", value)), false, name);
});

void test("a review-only ref reads the number its checks read", () => {
  const flat = { ...policy, ref: "github.com-org-demo#17" } as unknown as LandingPolicy;
  const skip = foreignRows(args, flat, []);
  assert.equal(skip(review("github.com-org-demo#9999")), true);
  for (const same of ["github.com-org-demo#17", target, "#17"])
    assert.equal(skip(review(same)), false, same);
});

void test("rows without a per-item meaning stay", () => {
  assert.equal(skips(row({ event: "identity-correction", repo: "demo", ref: "#9999" })), false);
  assert.equal(skips(row({ event: "retro", repo: "demo" })), false);
  assert.equal(skips(row({ repo: "demo", ref: "#9999" })), false);
  assert.equal(skips(review(9999)), false);
});

void test("an unfamiliar policy skips nothing", () => {
  const legacy = { ...policy, legacyItem: { ref: "x" } } as unknown as LandingPolicy;
  const local = { ...policy, ref: "task-7" } as unknown as LandingPolicy;
  const unnamed = { ...policy, repo: null } as unknown as LandingPolicy;
  for (const p of [legacy, local, unnamed])
    assert.equal(foreignRows(args, p, [])(review("#9999")), false);
  assert.equal(foreignRows({ ...args, plan_ref: "p" }, policy, [])(review("#9999")), false);
});

void test("a target ref whose key is cut skips nothing", () => {
  // 65 characters ending in #179: the 64-character key ends in #17.
  const raw = `github.com/org/${"r".repeat(46)}#179`;
  const cut = { ...policy, ref: cleanRef(raw) } as unknown as LandingPolicy;
  assert.equal(raw.length, 65);
  assert.equal(foreignRows({ ...args, ref: raw }, cut, [])(review("#17")), false);
  assert.equal(foreignRows(args, cut, [])(review("#17")), false);
});

void test("a target number with a leading zero skips nothing", () => {
  const ref = "github.com/org/demo#017";
  const padded = { ...policy, ref } as unknown as LandingPolicy;
  assert.equal(foreignRows({ ...args, ref }, padded, [])(review("#17")), false);
});
