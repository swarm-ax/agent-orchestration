import assert from "node:assert/strict";
import { mkdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { Deferral } from "../shared/result.ts";
import { outcome } from "./dispatch-gate.ts";
import { build, envOf, plan, row } from "./item-harness.process.test.ts";
import { viewPlan } from "./plan-file.ts";
import { itemHost } from "./read-host.ts";
import { itemsLayout } from "./table.ts";

for (const written of [false, true]) {
  void test("gate index changes after preflight with receipt written: " + String(written), () => {
    const c = {
      name: "gate",
      args: [],
      env: { AO_HOST_ID: "fixture" },
      files: { "p.md": plan([row("a", "First")]) },
      home: { "assets.yaml": "{}\n", "ledger.jsonl.gates.json": "{}" },
    };
    const box = build(c);
    try {
      const env = envOf(box, c);
      const file = viewPlan(join(box.work, "p.md"));
      const layout = itemsLayout(file);
      assert.ok(layout);
      const first = layout.rows[0];
      assert.ok(first);
      const target = {
        env,
        host: itemHost(env),
        plan: file,
        layout,
        row: first,
        book: {},
        item: "a",
        step: "review",
        now: "2026-02-03T04:05:06.000000+02:00",
      };
      const edit = outcome(
        target,
        ["request: test"],
        "next",
        written ? undefined : "dispatch-reconcile",
        written ? "{}\n" : undefined,
      );
      const index = join(box.home, "ledger.jsonl.gates.json");
      rmSync(index);
      mkdirSync(index);
      const commit = edit.commit;
      assert.ok(commit);
      const run = () => commit(() => edit.result);
      if (!written) assert.throws(run, Deferral);
      else {
        const result = run();
        assert.equal(result.status, "handled");
        assert.ok(result.stdout.startsWith("note: gate telemetry could not be recorded"));
        assert.equal(readFileSync(file.path + ".dispatch.json", "utf8"), "{}\n");
      }
    } finally {
      rmSync(box.dir, { recursive: true, force: true });
    }
  });
}
