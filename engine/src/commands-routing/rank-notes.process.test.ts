import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { readOrUpdateGolden, runWithPythonOracle } from "../../tooling/python-oracle.ts";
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

function pythonNoteLines(notes: string[]): string[] {
  const output = execFileSync(
    "python3",
    [
      "-I",
      "-c",
      "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_core; print(*orch_core._note_lines(json.load(sys.stdin)), sep='\\n')",
      SCRIPTS_DIR,
    ],
    { encoding: "utf8", input: JSON.stringify(notes) },
  );
  return output.endsWith("\n") ? output.slice(0, -1).split("\n") : output.split("\n");
}

void test("compact note output matches frozen golden fixture", () => {
  const expected = readOrUpdateGolden(GOLDEN_PATH, () => pythonNoteLines(NOTES));
  assert.deepStrictEqual(noteLines([], NOTES), expected);
});

void test("compact note output matches live Python oracle byte for byte", (t) => {
  runWithPythonOracle(t, () => {
    const expected = readOrUpdateGolden(GOLDEN_PATH, () => pythonNoteLines(NOTES));
    const python = pythonNoteLines(NOTES);
    assert.deepStrictEqual(python, expected);
    assert.deepStrictEqual(noteLines([], NOTES), python);
  });
});
