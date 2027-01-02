import assert from "node:assert/strict";
import { test } from "node:test";

import { answers, work, type Call, type Host, type Kit } from "./alias-evidence-fixture.test.ts";

const both = ["github", "forge"] as const;
const ALIAS = "whether to map";
const aliases = "  ledger:\n    repo_aliases:\n      cand-alias: candidate\n";
const label = "    legacy_item_refs: {github.com/org/demo#7: {repo: candidate, ref: work}}\n";
type Case = [cell: string, call: Omit<Call, "host">, hosts?: readonly Host[]];

const upper = (k: Kit) => ({ base: k.base.toUpperCase() });
const renamed = (namespace: string) => (k: Kit) =>
  k.plan().map((row) => ({
    ...row,
    ref_identity: { version: 1, kind: "local", namespace, local_id: "work" },
  }));
const two = (k: Kit) => {
  const [first = {}, second = {}] = k.plan("work2");
  return [...k.plan(), first, { ...second, ...upper(k) }];
};
const live = { source: "live" } as const;
const overlaps: Case[] = [
  [
    "E15 plan named by legacy_item_refs",
    { ...live, assets: label, rows: (k) => k.plan() },
    ["github"],
  ],
  ["E16 reviewed plan", { ...live, rows: (k) => k.plan() }],
  ["E32 two plans, uppercase", { ...live, rows: (k) => [...two(k), k.row({ repo: "example" })] }],
  [
    "E33 one plan, uppercase",
    {
      ...live,
      rows: (k) => {
        const [first = {}, second = {}] = k.plan();
        return [first, { ...second, ...upper(k), head: k.head.toUpperCase() }];
      },
    },
  ],
  [
    "E42 exact spelling",
    { ...live, rows: (k) => [k.row({ ...work, ref_identity: undefined }), ...k.plan()] },
  ],
  ["E43 aliased namespace", { ...live, assets: aliases, rows: renamed("cand-alias") }],
  ["E43 foreign namespace", { ...live, rows: renamed("elsewhere") }],
  [
    "E44 aliased namespace and project",
    { ...live, assets: aliases, rows: (k) => k.plan("work", { repo: "cand-alias" }) },
  ],
  ["E34 two plans, uppercase", { source: "absent", ref: () => "#7", rows: two }],
  ["reviewed plan, no forge", { source: "absent", ref: () => "#7", rows: (k) => k.plan() }],
  ["reviewed plan, saved state", { source: "saved", rows: (k) => k.plan() }],
  [
    "plan of the base project, saved state",
    { source: "saved", rows: (k) => k.plan("work", { repo: "example" }) },
  ],
];
for (const [cell, given, hosts = both] of overlaps)
  for (const host of hosts)
    void test(`overlapping plan ${cell}: ${given.source} ${host}`, (t) => {
      const { python, native } = answers(t, { ...given, host });
      assert.ok(!python.reply.stdout.includes(ALIAS), python.reply.stdout);
      assert.equal(python.wrote, false);
      assert.equal(native.wrote, false);
      if (native.reply.status !== "handled") {
        assert.equal(native.calls, "");
        return;
      }
      assert.ok(!native.reply.stdout.includes(ALIAS), native.reply.stdout);
      assert.equal(native.reply.exitCode, python.reply.exitCode);
    });

const apart: [title: string, more: Partial<Call>, rows: Call["rows"]][] = [
  ["the change lacks the plan", { sibling: true }, (k) => k.plan()],
  ["a plan without a review", {}, (k) => k.plan().slice(0, 1)],
  [
    "a plan on another base",
    {},
    (k) => k.plan("work", { base: "1".repeat(40), head: "2".repeat(40) }),
  ],
];
for (const [title, more, rows] of apart)
  for (const source of ["live", "saved", "absent"] as const)
    void test(`the alias stays when ${title}: ${source}`, (t) => {
      const ref = source === "absent" ? { ref: () => "#7" } : {};
      const { python, native } = answers(t, { host: "github", source, rows, ...ref, ...more });
      assert.ok(python.reply.stdout.includes(ALIAS), python.reply.stdout);
      assert.deepEqual(native.reply, { status: "handled", ...python.reply });
      assert.equal(native.calls, python.calls);
      assert.equal(native.wrote, python.wrote);
    });
