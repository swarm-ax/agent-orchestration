import assert from "node:assert/strict";
import { globSync } from "node:fs";
import test from "node:test";

import { referenceReaders } from "./reference-readers.ts";
import { isExclusiveTest, NATIVE_TESTS, selectTestGroups } from "./run-tests.ts";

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
