import assert from "node:assert/strict";
import { globSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";

import {
  focusedConcurrency,
  isExclusiveTest,
  NATIVE_TESTS,
  processWeights,
  selectTestGroups,
} from "../run-tests.ts";
import { scratchRoot } from "../scratch-root.ts";

const engineRoot = join(import.meta.dirname, "../..");

void test("the MCP load and new perf files only run in the exclusive group", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-runner-perf-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const unit = "sample.test.ts";
  const process = "sample.process.test.ts";
  const exclusive = ["src/foo/bar.perf.test.ts", "src/mcp/load.process.test.ts"];
  for (const file of [unit, process, ...exclusive]) {
    const path = join(cwd, file);
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, 'import { test } from "node:test"; test("sample", () => {});\n');
  }

  assert.deepEqual(selectTestGroups({ group: "unit" }, cwd)[0]?.[1], [unit]);
  assert.deepEqual(selectTestGroups({ group: "process", shard: "1/1" }, cwd)[0]?.[1], [process]);
  assert.deepEqual(selectTestGroups({ group: "exclusive" }, cwd), [["exclusive", exclusive, 1]]);
  assert.deepEqual(
    selectTestGroups({}, cwd).map(([label, files]) => [label, files]),
    [
      ["unit", [unit]],
      ["process", [process]],
      ["exclusive", exclusive],
    ],
  );
  assert.equal(focusedConcurrency([unit, ...exclusive], cwd, "", "4"), 1);
  const filesFile = join(cwd, "process-files.txt");
  for (const file of exclusive) {
    writeFileSync(filesFile, file);
    assert.throws(
      () => selectTestGroups({ group: "process", shard: "1/1", "files-file": filesFile }, cwd),
      /Unknown process test/u,
    );
  }
});

void test("unit, process shards and exclusive are disjoint on the real engine tree", () => {
  const files = globSync("**/*.test.ts", { cwd: engineRoot, exclude: ["**/node_modules/**"] });
  const perf = files.filter((file) => file.endsWith(".perf.test.ts"));
  assert.ok(perf.length > 0, "expected real *.perf.test.ts files in engine/");
  const groups = [
    ...selectTestGroups({ group: "unit" }, engineRoot),
    ...["1/4", "2/4", "3/4", "4/4"].flatMap((shard) =>
      selectTestGroups({ group: "process", shard }, engineRoot),
    ),
    ...selectTestGroups({ group: "exclusive" }, engineRoot),
  ];
  const scheduled = groups.flatMap(([, paths]) => paths).sort();
  assert.deepEqual(scheduled, files.filter((file) => !NATIVE_TESTS.has(file)).sort());
  const exclusive = groups.find(([name]) => name === "exclusive");
  assert.ok(exclusive);
  assert.equal(exclusive[2], 1);
  for (const file of [...perf, "src/mcp/load.process.test.ts"]) {
    assert.ok(exclusive[1].includes(file), `exclusive must include ${file}`);
    assert.equal(processWeights.has(file), false, `remove the shard weight for ${file}`);
  }
  assert.deepEqual(exclusive[1], files.filter(isExclusiveTest).sort());
});
