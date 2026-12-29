// Regression guard for the landing pre-filter: each row below already decides `land-check` without it.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { ledger, other, review, setup } from "./review-only-fixture.test.ts";

type Row = Record<string, unknown>;
type Fx = ReturnType<typeof setup>;

function answer(fx: Fx, rows: readonly Row[]): string {
  const path = ledger(fx, "ts.jsonl", rows);
  rmSync(`${fx.dir}/receipt.json`, { force: true });
  const out = landCheckCmd([...fx.args, "--ledger", path], fx.options);
  if (out.status === "defer") return "defer " + out.reason;
  assert.equal(out.status, "handled");
  return out.status === "handled" ? `${out.exitCode} ${out.stdout.split("\n")[0]}` : out.status;
}

const counted: readonly [name: string, row: (fx: Fx) => Row, expected: RegExp][] = [
  [
    "an aliased repository",
    (fx) => other(fx.target, "old-demo", { ...review, base: fx.base, head: fx.head }),
    /^3 review findings: other-1/,
  ],
  ["#N", () => other("#17", "demo", review), /alt-unbound-dirty/],
  ["PR-N", () => other("PR-17", "demo", review), /alt-unbound-dirty/],
  ["a case variant", () => other("GitHub.com/Org/Demo#17", "demo", review), /complex ref/],
  ["a URL", () => other("https://github.com/org/demo/pull/17", "demo", review), /complex ref/],
  ["the flattened ref", () => other("github.com-org-demo#17", "demo", review), /flattened/],
  [
    "identity-correction",
    () => ({ event: "identity-correction", repo: "demo", ref: "#9999" }),
    /identity-correction/,
  ],
  ["a scope event", () => other("#17", "demo", { event: "scope" }), /scope event|complex/],
  [
    "a select",
    () => other("#17", "demo", { event: "select", role: "implementer" }),
    /scope event/,
  ],
  ["a non-canonical field", () => other("#9999", "demo", { run_id: 5 }), /run_id is not canonical/],
  ["an integer-like key", () => other("#9999", "demo", { x: { "1": 1 } }), /integer-like key/],
  ["a percent ref", () => other("#9999%", "demo", review), /complex ref/],
  [
    "another ref whose identity names the subject",
    () => other("#9999", "demo", { ...review, ref_identity: { item_id: "17" } }),
    /unverified ref identity/,
  ],
  [
    "a local plan on the target base",
    (fx) => other("my-plan", "demo", { event: "implementation", base: fx.base, head: fx.head }),
    /local plan/,
  ],
];

for (const [name, row, expected] of counted)
  void test(`land-check still counts ${name}`, (t: TestContext) => {
    const fx = setup(t);
    for (const rows of [[row(fx), fx.clean], [row(fx)]])
      assert.match(answer(fx, rows), expected, name);
  });

void test("land-check answers the same with rows of other items", (t) => {
  const fx = setup(t);
  const noise = [
    other("#9999", "demo", review),
    other("PR-9998", "demo", review),
    other("github.com/org/demo#9999", "demo", review),
    other("github.com-org-demo#9999", "demo", { event: "select", role: "implementer" }),
    other("demo#9999", "demo", { ...review, ref_identity: { item_id: "9999" } }),
    other("https:-github.com-org-demo-pull-9999", "demo", review),
    other("#9999", "elsewhere", { event: "retro" }),
    other("#9999", "demo", { ...review, linked_issues: [fx.target] }),
  ];
  for (const rows of [[fx.clean], []])
    assert.equal(answer(fx, [...noise, ...rows]), answer(fx, rows));
});
