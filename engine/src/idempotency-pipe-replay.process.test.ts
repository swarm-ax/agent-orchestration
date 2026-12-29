import assert from "node:assert/strict";
import { mkdirSync, readFileSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { executePipe } from "./pipe/executor.ts";
import { pipeFixture } from "./pipe/pipe-parity-fixture.fixture.ts";

const log = (id: string, after: string[]) => ({
  id,
  operation: "log",
  args: { argv: ["--event", "friction", "--repo", "fixture", "--ref", id, "--note", id] },
  after,
});
const steps = [log("one", []), log("two", ["one"])];
const third = log("three", ["two"]);

for (const mode of ["veto", "missing"]) {
  void test(
    "pipe replays a completed run and its prefix without running either step again: " + mode,
    (t) => {
      const fx = pipeFixture(t, { assetsYaml: "providers: {}\n" });
      const dir = join(fx.home, "state");
      mkdirSync(dir);
      const stateDbPath = join(dir, "pipe.sqlite");
      const opts = { stateDbPath, idempotencyKey: "pipe", env: fx.env };
      const first = executePipe({ steps }, opts);
      assert.equal(first.exitCode, 0);
      const ledger = join(fx.home, "ledger.jsonl");
      const rows = readFileSync(ledger, "utf8");
      assert.equal(rows.trimEnd().split("\n").length, 2);
      const expected = first.steps.map((step) => ({ ...step, replayed: true }));
      if (mode === "missing") {
        unlinkSync(join(fx.bin, "python3"));
        delete fx.env.AO_ALLOW_PYTHON;
      }
      fx.resetTraces();
      const replay = executePipe({ steps }, opts);
      assert.equal(replay.exitCode, 0);
      assert.deepEqual(replay.steps, expected);
      assert.equal(fx.workerSpawns(), 0);
      assert.equal(readFileSync(ledger, "utf8"), rows);
      const resumed = executePipe({ steps: [...steps, third] }, opts);
      assert.equal(resumed.exitCode, 0);
      assert.deepEqual(resumed.steps.slice(0, 2), expected);
      assert.equal(resumed.steps[2]?.status, "completed");
      assert.equal(fx.workerSpawns(), 1);
      assert.equal(fx.pySpawns(), "");
      const after = readFileSync(ledger, "utf8");
      assert.ok(after.startsWith(rows));
      assert.equal(after.trimEnd().split("\n").length, 3);
    },
  );
}
