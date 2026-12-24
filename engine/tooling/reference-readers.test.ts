import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import test from "node:test";

import { referenceReaders } from "./reference-readers.ts";

const sources = new Map([
  ["a.test.ts", 'new URL("../skills/agent-orchestration/references/review.md", import.meta.url)'],
  ["b.test.ts", 'join(root, "skills/agent-orchestration/SKILL.md")'],
  ["c.test.ts", 'skillFile("SKILL.md")'],
  ["d.test.ts", 'import { x } from "./helper.ts";'],
  ["helper.ts", 'readFileSync(skillFile("references/review.md"))'],
  ["e.test.ts", 'writeFileSync("assets.yaml", "preferences/x")'],
  ["f.test.ts", 'import { y } from "./plain.ts";'],
  ["plain.ts", "export const y = 1;"],
]);
const read = (path: string) => sources.get(path) ?? "";
const select = (...names: string[]) => referenceReaders(names, read);

void test("selects tests that name a references file, SKILL.md or skillFile", () => {
  assert.deepEqual(select("a.test.ts"), ["a.test.ts"]);
  assert.deepEqual(select("b.test.ts"), ["b.test.ts"]);
  assert.deepEqual(select("c.test.ts"), ["c.test.ts"]);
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
    "src/rule-cards/rule-cards.test.ts",
    "src/tools-cli.process.test.ts",
  ]) {
    assert.ok(selected.includes(known), known);
  }
  assert.ok(selected.length < files.length / 4, "only the readers, not the suite");
});

void test("run-tests.ts offers the references group that CI runs", () => {
  const runner = readFileSync(new URL("run-tests.ts", import.meta.url), "utf8");
  assert.match(runner, /\["references", referenceReaders\(files\), /u);
});
