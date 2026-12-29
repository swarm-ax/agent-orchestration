// Refresh frozen golden (outside CI): node tooling/regen-golden.ts rank-notes
import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { pythonOracleMode, readGolden, runPythonOracle } from "../../tooling/python-oracle.ts";
import { noteLines } from "./rank.ts";

const NOTES = [
  ...Array.from({ length: 12 }, (_, i) => `pool${i}:offer: provider exhausted`),
  "pool0:second: provider exhausted",
  "advisory: quota pacing near reset: extra detail",
  ": empty label",
  "standalone",
  ...Array.from({ length: 9 }, (_, i) => `pool: reason ${i}`),
];

const GOLDEN_PATH = fileURLToPath(new URL("./fixtures/rank-notes.golden.json", import.meta.url));
const SCRIPTS_DIR = fileURLToPath(
  new URL("../../../skills/agent-orchestration/scripts/", import.meta.url),
);
const ORACLE_ARGS = [
  "-I",
  "-c",
  "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_core; print(*orch_core._note_lines(json.load(sys.stdin)), sep='\\n')",
  SCRIPTS_DIR,
];

void test("compact note output matches frozen golden fixture", () => {
  const expected = readGolden<string[]>(GOLDEN_PATH);
  assert.deepStrictEqual(noteLines([], NOTES), expected);
});

void test("compact note output matches live Python oracle byte for byte", (t) => {
  // capability: the Python oracle must be enabled
  if (pythonOracleMode() === "skip") {
    t.skip("python oracle skipped: AO_ALLOW_PYTHON=0");
    return;
  }
  const expected = readGolden<string[]>(GOLDEN_PATH);
  const raw = runPythonOracle(ORACLE_ARGS, { input: JSON.stringify(NOTES) });
  assert.deepStrictEqual(raw, Buffer.from(`${expected.join("\n")}\n`, "utf8"));
  assert.deepStrictEqual(Buffer.from(`${noteLines([], NOTES).join("\n")}\n`, "utf8"), raw);
});
