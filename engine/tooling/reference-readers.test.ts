import assert from "node:assert/strict";
import { globSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import test from "node:test";

import { referenceReaders } from "./reference-readers.ts";
import {
  DEFAULT_PROCESS_WEIGHT,
  isExclusiveTest,
  NATIVE_TESTS,
  processShard,
  processWeights,
  selectTestGroups,
} from "./run-tests.ts";
import { scratchRoot } from "./scratch-root.ts";

const sources = new Map([
  ["a.test.ts", 'new URL("../skills/agent-orchestration/references/review.md", import.meta.url)'],
  ["b.test.ts", 'join(root, "skills/agent-orchestration/SKILL.md")'],
  ["c.test.ts", 'skillFile("SKILL.md")'],
  ["d.test.ts", 'import { x } from "./helper.ts";'],
  ["helper.ts", 'readFileSync(skillFile("references/review.md"))'],
  ["e.test.ts", 'writeFileSync("assets.yaml", "preferences/x")'],
  ["f.test.ts", 'import { y } from "./plain.ts";'],
  ["g.test.ts", 'join(root, "skills", "agent-orchestration", "references", name)'],
  ["h.test.ts", 'call(1, "orch_query", { op: "guide", topic: "escalation" })'],
  ["i.test.ts", 'const uri = "orch://guides/review";'],
  ["j.test.ts", 'copyFileSync(join(source, "SKILL.md"), target)'],
  ["plain.ts", "export const y = 1;"],
]);
const read = (path: string) => sources.get(path) ?? "";
const select = (...names: string[]) => referenceReaders(names, read);

void test("selects tests that name a references file, SKILL.md or skillFile", () => {
  assert.deepEqual(select("a.test.ts"), ["a.test.ts"]);
  assert.deepEqual(select("b.test.ts"), ["b.test.ts"]);
  assert.deepEqual(select("c.test.ts"), ["c.test.ts"]);
});

void test("selects tests that build the path in pieces or read the guides through MCP", () => {
  for (const name of ["g.test.ts", "h.test.ts", "i.test.ts", "j.test.ts"]) {
    assert.deepEqual(select(name), [name], name);
  }
});

void test("selects a test whose direct import reads the skill files", () => {
  assert.deepEqual(select("d.test.ts"), ["d.test.ts"]);
  assert.deepEqual(select("f.test.ts"), []);
});

void test("does not select preferences paths", () => {
  assert.deepEqual(select("e.test.ts"), []);
});

void test("the checkout's known readers of references and SKILL.md are selected", () => {
  const files = globSync("**/*.test.ts", { exclude: ["**/node_modules/**"] });
  const selected = referenceReaders(files);
  for (const known of [
    "src/brief.test.ts",
    "src/commands/review/round-report.test.ts",
    "src/commands/ledger/harness.process.test.ts",
    "src/mcp/guides.test.ts",
    "src/mcp/load.process.test.ts",
    "src/mcp/resources.process.test.ts",
    "src/mcp/conformance.process.test.ts",
    "src/mcp/entry.process.test.ts",
    "src/mcp/http.test.ts",
    "src/mcp/server.test.ts",
    "src/rule-cards/rule-cards.test.ts",
    "src/slice-router/must-answer.process.test.ts",
    "src/tools-cli.process.test.ts",
    "tooling/evals/adapter.test.ts",
    "tooling/native-rpc.process.test.ts",
  ]) {
    assert.ok(selected.includes(known), known);
  }
  assert.ok(selected.length < files.length / 4, "only the readers, not the suite");
});

void test("run-tests.ts offers the references group that CI runs", () => {
  const byLabel = new Map(
    selectTestGroups({ group: "references" }).map(([label, paths, limit]) => [
      label,
      { paths, limit },
    ]),
  );
  const references = byLabel.get("references");
  const exclusive = byLabel.get("references-exclusive");
  assert.ok(references !== undefined && references.paths.length > 0);
  assert.ok(exclusive !== undefined && exclusive.limit === 1);
  assert.ok(exclusive.paths.includes("src/mcp/load.process.test.ts"));
  for (const file of references.paths) {
    assert.equal(isExclusiveTest(file), false, `references must exclude ${file}`);
    assert.equal(NATIVE_TESTS.has(file), false, `references must exclude ${file}`);
  }
  for (const file of exclusive.paths) {
    assert.equal(isExclusiveTest(file), true, `references-exclusive must be exclusive: ${file}`);
    assert.equal(NATIVE_TESTS.has(file), false, `references-exclusive must exclude ${file}`);
  }
});

void test("sharded references partition parallel and exclusive readers without losing isolation", (t) => {
  const cwd = mkdtempSync(join(scratchRoot(), "ao-ref-shards-"));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const writeReader = (rel: string) => {
    const full = join(cwd, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, 'export const doc = "references/example.md";\n');
  };
  for (const file of [
    "a.process.test.ts",
    "b.process.test.ts",
    "c.process.test.ts",
    "d.process.test.ts",
    "u1.test.ts",
    "u2.test.ts",
    "src/daemon.process.test.ts",
    "src/mcp/load.process.test.ts",
    "tooling/no-python-bundle-smoke.process.test.ts",
    "src/core/policy-native.process.test.ts",
  ]) {
    writeReader(file);
  }

  const unsharded = new Map(
    selectTestGroups({ group: "references" }, cwd).map(([label, paths]) => [label, paths]),
  );
  for (const count of [1, 2, 4]) {
    const parallelAll: string[] = [];
    const exclusiveAll: string[] = [];
    for (let index = 1; index <= count; index++) {
      const groups = new Map(
        selectTestGroups({ group: "references", shard: `${index}/${count}` }, cwd).map(
          ([label, paths, limit]) => [label, { paths, limit }],
        ),
      );
      const parallel = groups.get("references");
      const exclusive = groups.get("references-exclusive");
      assert.ok(parallel !== undefined && parallel.paths.length > 0);
      assert.ok(exclusive !== undefined && exclusive.limit === 1);
      parallelAll.push(...parallel.paths);
      exclusiveAll.push(...exclusive.paths);
    }
    assert.deepEqual([...parallelAll].sort(), unsharded.get("references"));
    assert.equal(new Set(parallelAll).size, parallelAll.length);
    assert.deepEqual([...exclusiveAll].sort(), unsharded.get("references-exclusive"));
    assert.equal(new Set(exclusiveAll).size, exclusiveAll.length);
  }

  assert.throws(
    () => selectTestGroups({ group: "unit", shard: "1/2" }, cwd),
    /--shard requires --group process or --group references/u,
  );
  assert.throws(
    () => selectTestGroups({ group: "references", "files-file": "list.txt" }, cwd),
    /--files-file requires --group process/u,
  );
  assert.throws(
    () => selectTestGroups({ group: "references", shard: "5/4" }, cwd),
    /--shard must be a 1-based index\/count/u,
  );
  assert.throws(
    () => selectTestGroups({ group: "references", shard: "1/99" }, cwd),
    /--shard must be a 1-based index\/count/u,
  );
});

void test("processShard weights unit files at 1s when balancing mixed process and unit tests", () => {
  const mixed = [
    "unweighted.process.test.ts",
    "u1.test.ts",
    "u2.test.ts",
    "u3.test.ts",
    "u4.test.ts",
  ].sort();
  assert.deepEqual(processShard(mixed, "1/2"), ["unweighted.process.test.ts"]);
  assert.deepEqual(processShard(mixed, "2/2"), [
    "u1.test.ts",
    "u2.test.ts",
    "u3.test.ts",
    "u4.test.ts",
  ]);
});

void test("workflow ts-references shards cover every repo reference reader and stay balanced", () => {
  const workflow = readFileSync(
    join(import.meta.dirname, "../../.github/workflows/typescript.yml"),
    "utf8",
  );
  const refsJob = workflow.split("\n  ts-references:\n")[1]?.split("\n  typescript:\n")[0];
  assert.ok(refsJob !== undefined, "expected ts-references job in typescript.yml");
  const match = /^\s+shard:\s*(\[[^\n]+\])$/mu.exec(refsJob);
  assert.ok(match !== null, "expected matrix shard list in ts-references");
  const shards = JSON.parse(match[1] ?? "") as string[];
  assert.ok(shards.length >= 4, `expected at least 4 ts-references shards, got ${shards.length}`);
  assert.deepEqual(
    shards,
    Array.from({ length: shards.length }, (_, i) => `${i + 1}/${shards.length}`),
  );

  const unsharded = new Map(
    selectTestGroups({ group: "references" }).map(([label, paths]) => [label, paths]),
  );
  const parallelSeen: string[] = [];
  const exclusiveSeen: string[] = [];
  const procWeightsPerShard: number[] = [];
  const maxExclusivePerShard = Math.ceil(
    (unsharded.get("references-exclusive")?.length ?? 0) / shards.length,
  );
  for (const shard of shards) {
    const groups = new Map(
      selectTestGroups({ group: "references", shard }).map(([label, paths, limit]) => [
        label,
        { paths, limit },
      ]),
    );
    const parallel = groups.get("references");
    const exclusive = groups.get("references-exclusive");
    assert.ok(parallel !== undefined && parallel.paths.length > 0, shard);
    assert.ok(exclusive !== undefined && exclusive.limit === 1, shard);
    assert.ok(exclusive.paths.length <= maxExclusivePerShard, shard);
    parallelSeen.push(...parallel.paths);
    exclusiveSeen.push(...exclusive.paths);
    const procWeight = parallel.paths
      .filter((file) => file.endsWith(".process.test.ts"))
      .reduce((sum, file) => sum + (processWeights.get(file) ?? DEFAULT_PROCESS_WEIGHT), 0);
    procWeightsPerShard.push(Math.round(procWeight * 10) / 10);
  }
  assert.deepEqual([...parallelSeen].sort(), unsharded.get("references"));
  assert.equal(new Set(parallelSeen).size, parallelSeen.length);
  assert.deepEqual([...exclusiveSeen].sort(), unsharded.get("references-exclusive"));
  assert.equal(new Set(exclusiveSeen).size, exclusiveSeen.length);
  const spread = Math.max(...procWeightsPerShard) - Math.min(...procWeightsPerShard);
  assert.ok(
    spread <= 60,
    `ts-references process weight spread too high (${spread.toFixed(1)}s): ${procWeightsPerShard.join(", ")}`,
  );
  const maxWeight = Math.max(...procWeightsPerShard);
  if (maxWeight > 1400) {
    console.warn(
      `warning: ts-references worst shard weight is ${maxWeight}s; increase matrix.shard count in .github/workflows/typescript.yml`,
    );
  }
});
