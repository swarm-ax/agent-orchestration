import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { scratchRoot } from "../scratch-root.ts";
import {
  DEFAULT_CLK_TCK,
  formatTestFileTiming,
  parseProcStatCpuMs,
  readCpuOutputMs,
  readProcStatCpuMs,
} from "./cpu-hook.ts";

function makeStatLine(
  comm: string,
  ticks: readonly [
    utime: number | string,
    stime: number | string,
    cutime: number | string,
    cstime: number | string,
  ],
): string {
  const [utime, stime, cutime, cstime] = ticks;
  return `4242 (${comm}) S 1000 4242 4242 0 -1 4194304 123 0 0 0 ${utime} ${stime} ${cutime} ${cstime} 20 0 1 0 999999`;
}

void test("parseProcStatCpuMs sums utime, stime, cutime, and cstime across CLK_TCK values", () => {
  const stat = makeStatLine("node", [12, 3, 25, 5]);
  assert.equal(parseProcStatCpuMs(stat), 450);
  assert.equal(parseProcStatCpuMs(stat, DEFAULT_CLK_TCK), 450);
  assert.equal(parseProcStatCpuMs(stat, 250), 180);
  assert.equal(parseProcStatCpuMs(stat, 1000), 45);
  assert.equal(parseProcStatCpuMs(makeStatLine("node", [1, 0, 0, 0]), 128), 8);
});

void test("parseProcStatCpuMs parses strictly after lastIndexOf(')') + 2 for comm with spaces and parentheses", () => {
  const stat = makeStatLine("node worker (child ) 1) ))", [10, 4, 30, 6]);
  assert.equal(parseProcStatCpuMs(stat), 500);
});

void test("parseProcStatCpuMs rejects malformed, truncated, and invalid-tick inputs", () => {
  assert.equal(parseProcStatCpuMs(""), null);
  assert.equal(parseProcStatCpuMs("4242 node S 1 2 3 4 5 6 7 8 9 10 11 12 13 14"), null);
  assert.equal(parseProcStatCpuMs("4242 (node)S 1 2 3 4 5 6 7 8 9 10 11 12 13 14"), null);
  assert.equal(parseProcStatCpuMs("4242 (node) S 1 2 3 4 5 6 7 8 9 10 11 12 13"), null);
  assert.equal(parseProcStatCpuMs(makeStatLine("node", ["x", 1, 2, 3])), null);
  assert.equal(parseProcStatCpuMs(makeStatLine("node", [1, -2, 3, 4])), null);
  assert.equal(parseProcStatCpuMs(makeStatLine("node", [1, 2, 3, 4]), 0), null);
  assert.equal(parseProcStatCpuMs(makeStatLine("node", [1, 2, 3, 4]), -100), null);
  assert.equal(parseProcStatCpuMs(makeStatLine("node", [1, 2, 3, 4]), Number.NaN), null);
});

void test("readProcStatCpuMs returns null gracefully when /proc/self/stat is absent", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-cpu-stat-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const missing = join(dir, "missing-stat");
  assert.equal(readProcStatCpuMs(missing), null);

  const fixture = join(dir, "stat");
  writeFileSync(fixture, makeStatLine("node (test)", [7, 2, 11, 1]), "utf8");
  assert.equal(readProcStatCpuMs(fixture), 210);
});

void test("readCpuOutputMs parses valid CPU output, removes the temp file, and handles missing or corrupt files", (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-cpu-out-unit-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const missing = join(dir, "absent.txt");
  assert.equal(readCpuOutputMs(missing), null);

  const valid = join(dir, "valid.txt");
  writeFileSync(valid, "340\n", "utf8");
  assert.equal(readCpuOutputMs(valid), 340);
  assert.equal(existsSync(valid), false);

  const corrupt = join(dir, "corrupt.txt");
  writeFileSync(corrupt, "not-a-number\n", "utf8");
  assert.equal(readCpuOutputMs(corrupt), null);
  assert.equal(existsSync(corrupt), false);
});

void test("formatTestFileTiming formats numeric ms and na cleanly", () => {
  assert.equal(
    formatTestFileTiming("process", "src/example.process.test.ts", 1234, 890),
    "test-file-timing group=process file=src/example.process.test.ts wall=1234ms cpu=890ms",
  );
  assert.equal(
    formatTestFileTiming("unit", "src/example.test.ts", 50, null),
    "test-file-timing group=unit file=src/example.test.ts wall=50ms cpu=na",
  );
});
