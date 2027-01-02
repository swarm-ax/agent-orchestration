import assert from "node:assert/strict";
import { test } from "node:test";

import {
  PROCESS_CPU_CAP_MS,
  UNIT_CPU_CAP_MS,
  cpuCapMsForTest,
  evaluateCpuAdvisory,
} from "./cpu-advisory.ts";

void test("cpuCapMsForTest applies 10s cap to unit tests and 60s cap to process/exclusive/native/perf tests", () => {
  assert.equal(UNIT_CPU_CAP_MS, 10_000);
  assert.equal(PROCESS_CPU_CAP_MS, 60_000);
  assert.equal(cpuCapMsForTest("unit", "src/a.test.ts"), 10_000);
  assert.equal(cpuCapMsForTest("process", "src/a.process.test.ts"), 60_000);
  assert.equal(cpuCapMsForTest("exclusive", "src/daemon.process.test.ts"), 60_000);
  assert.equal(cpuCapMsForTest("native", "src/core/policy-native.process.test.ts"), 60_000);
  assert.equal(cpuCapMsForTest("references-exclusive", "src/a.perf.test.ts"), 60_000);
  assert.equal(cpuCapMsForTest("references", "src/a.test.ts"), 10_000);
  assert.equal(cpuCapMsForTest("references", "src/a.process.test.ts"), 60_000);
  assert.equal(cpuCapMsForTest(null, "src/a.perf.test.ts"), 60_000);
});

void test("evaluateCpuAdvisory warns on slow changed process and unit tests with actionable guidance", () => {
  const changedFiles = new Set(["src/slow.process.test.ts", "src/slow-unit.test.ts"]);

  const procAdvisory = evaluateCpuAdvisory({
    group: "process",
    file: "src/slow.process.test.ts",
    cpuMs: 72_400,
    changedFiles,
    githubActions: true,
  });
  assert.ok(procAdvisory !== null);
  assert.match(procAdvisory.message, /engine\/src\/slow\.process\.test\.ts/u);
  assert.match(procAdvisory.message, /72\.4s CPU/u);
  assert.match(procAdvisory.message, /cap 60s/u);
  assert.match(
    procAdvisory.message,
    /pnpm -C engine exec node tooling\/run-tests\.ts src\/slow\.process\.test\.ts/u,
  );
  assert.match(procAdvisory.message, /\*\.fixture\.ts/u);
  assert.ok(procAdvisory.annotation !== null);
  assert.match(
    procAdvisory.annotation,
    /^::warning file=engine\/src\/slow\.process\.test\.ts::slow test /u,
  );

  const unitAdvisory = evaluateCpuAdvisory({
    group: "unit",
    file: "src/slow-unit.test.ts",
    cpuMs: 12_000,
    changedFiles,
    githubActions: false,
  });
  assert.ok(unitAdvisory !== null);
  assert.match(unitAdvisory.message, /engine\/src\/slow-unit\.test\.ts/u);
  assert.match(unitAdvisory.message, /12s CPU/u);
  assert.match(unitAdvisory.message, /cap 10s/u);
  assert.equal(unitAdvisory.annotation, null);
});

void test("evaluateCpuAdvisory stays silent for untouched, fast, unknown-diff, or cpu=na cases", () => {
  const changedFiles = new Set(["src/fast.process.test.ts", "src/missing-cpu.test.ts"]);

  assert.equal(
    evaluateCpuAdvisory({
      group: "process",
      file: "src/legacy-untouched.process.test.ts",
      cpuMs: 120_000,
      changedFiles,
      githubActions: true,
    }),
    null,
  );
  assert.equal(
    evaluateCpuAdvisory({
      group: "process",
      file: "src/fast.process.test.ts",
      cpuMs: 60_000,
      changedFiles,
      githubActions: true,
    }),
    null,
  );
  assert.equal(
    evaluateCpuAdvisory({
      group: "unit",
      file: "src/missing-cpu.test.ts",
      cpuMs: null,
      changedFiles,
      githubActions: true,
    }),
    null,
  );
  assert.equal(
    evaluateCpuAdvisory({
      group: "unit",
      file: "src/fast.process.test.ts",
      cpuMs: 999_999,
      changedFiles: null,
      githubActions: true,
    }),
    null,
  );
});
