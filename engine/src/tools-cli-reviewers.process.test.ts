import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, symlinkSync, truncateSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { testCliEntry } from "../tooling/test-cli-entry.ts";

void test("reviewers CLI dispatch and input handling", () => {
  const dir = mkdtempSync(join(tmpdir(), "reviewers-"));
  const file = join(dir, "input.json");
  const run = (...args: string[]) =>
    spawnSync(process.execPath, [testCliEntry(), "reviewers", ...args], { encoding: "utf8" });
  try {
    const help = run("--help");
    assert.equal(help.status, 0);
    assert.ok(help.stdout.trim().split("\n").length <= 5);
    const row = {
      modelId: "model-a",
      stratumKey: "std:full",
      snapshotEpoch: "epoch",
      effPrWeight: 8,
      overseverityNum: 2,
      confirmedHardNum: 3,
      otherBlockNum: 1,
      eProcessValue: 1,
      lastEventMs: 0,
    };
    writeFileSync(file, JSON.stringify([row]));
    assert.ok(
      run("table", "--input", file).stdout.includes(
        "model-a | std:full | 8.00 | 2.00 | 3.00 | 1.00",
      ),
    );
    assert.deepEqual(JSON.parse(run("table", "--input", file, "--json").stdout), [row]);
    const candidates = [
      {
        id: "lower",
        complementarityScore: 0.3,
        hardDefectRecall: 0.5,
        stage: 1,
        tierEligible: true,
      },
      {
        id: "higher",
        complementarityScore: 0.8,
        hardDefectRecall: 0.5,
        stage: 1,
        tierEligible: true,
      },
    ];
    writeFileSync(file, JSON.stringify(candidates));
    const ranked = JSON.parse(run("rank", "--input", file, "--stratum", "std:full").stdout) as {
      id: string;
    }[];
    assert.deepEqual(
      ranked.map((candidate) => candidate.id),
      ["higher", "lower"],
    );
    const rotation = {
      effPrWeight: 9,
      l90Osi: 0.5,
      contrivedBlockOnCurrentPr: true,
      alternativeAvailable: true,
      currentStage: 1,
      alternativeStage: 1,
      alternativeHardRecall: 0.8,
      fleetMeanHardRecall: 0.5,
      alternativeQuotaCritical: false,
    };
    writeFileSync(file, JSON.stringify(rotation));
    assert.equal(
      (JSON.parse(run("rotation", "--input", file).stdout) as { action: string }).action,
      "rotate",
    );
    writeFileSync(file, JSON.stringify({ ...rotation, alternativeQuotaCritical: true }));
    assert.equal(
      (JSON.parse(run("rotation", "--input", file).stdout) as { action: string }).action,
      "keep-warm",
    );
    writeFileSync(file, "[]");
    assert.equal(run("table", "--input", file).status, 0);
    assert.equal(run("table", "--input", file, "--json").stdout.trim(), "[]");
    assert.equal(run("rank", "--input", file, "--stratum", "std:full").status, 0);
    assert.equal(run("rank", "--input", file, "--stratum", "bad").status, 2);
    assert.equal(run("rotation", "--input", file).status, 2);
    for (const invalid of [[{}], ["bad"]]) {
      writeFileSync(file, JSON.stringify(invalid));
      assert.equal(run("rank", "--input", file, "--stratum", "std:full").status, 2);
    }
    writeFileSync(file, "[{}]");
    assert.equal(run("table", "--input", file, "--json").status, 2);
    writeFileSync(file, '{"eProcessAbuse":12}');
    assert.equal(
      (JSON.parse(run("abuse", "--input", file).stdout) as { flagged: boolean }).flagged,
      true,
    );
    assert.equal(run("rotation", "--input", file).status, 2);
    writeFileSync(file, '{"eProcessAbuse":"bad"}');
    assert.equal(run("abuse", "--input", file).status, 2);
    writeFileSync(file, "{");
    assert.equal(run("abuse", "--input", file).status, 2);
    assert.equal(run("table").status, 2);
    assert.equal(run("unknown").status, 2);
    const link = join(dir, "link");
    symlinkSync(file, link);
    assert.equal(run("table", "--input", link).status, 2);
    truncateSync(file, 32 * 1024 * 1024 + 1);
    assert.equal(run("table", "--input", file).status, 2);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
