import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/entry.ts";
import { decorateLocal } from "../review/node-round-io.ts";
import { capFixture } from "./cap-landing-fixture.test.ts";
import { precheckEntries, type RC } from "./entry-p9b1.ts";

const EVENTS = ["usage", "quota-sample"];
const SHA = "a".repeat(40);
const CLEAN = "github.com-org-demo#7";
const policy = (ref: string) =>
  ({
    repo: "demo",
    ref,
    names: new Set(["demo"]),
    trustedNames: new Set(["demo"]),
    aliases: new Map(),
    signal: "none",
    approvalAssets: parseYaml("") as YamlMap,
    options: { max_rounds: 3 },
  }) as unknown as RC["pol"]["lp"];

// Telemetry rows are not evidence about the item, whatever label or repository they carry.
for (const event of EVENTS) {
  void test("land-check ignores a " + event + " row natively, as Python does", (t) => {
    const fx = capFixture(t, { max_rounds: 2 });
    for (const repo of [null, "demo"]) {
      const telemetry = { event, repo, ref: "#7" };
      for (const rows of [
        [telemetry, ...fx.rounds(2)],
        [...fx.rounds(2), { ...telemetry, head: fx.head }],
      ]) {
        const out = fx.parity(rows, 0);
        assert.ok(!out.includes("shadow="), out);
      }
    }
  });

  void test("the review precheck skips a " + event + " row", (t) => {
    const dir = mkdtempSync(join(tmpdir(), "ao-telemetry-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const ledger = join(dir, "ledger.jsonl");
    const check = (ref: string, row: object, itemRef = ref) => {
      writeFileSync(ledger, JSON.stringify({ event, ...row }) + "\n");
      precheckEntries(ledger, { ref: itemRef, base: SHA, head: SHA }, policy(ref));
    };
    assert.doesNotThrow(() => check("item-1", { repo: null, ref: "item-1" }));
    assert.doesNotThrow(() => check(CLEAN, { repo: "demo", ref: CLEAN }, "github.com/org/demo#7"));
  });

  void test("a " + event + " row gets no local ref identity", () => {
    const row = { event, repo: "demo", ref: "PR-7" };
    assert.deepEqual(decorateLocal(row), row);
  });
}
