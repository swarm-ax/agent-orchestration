import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  readOrUpdateGolden,
  runPythonOracle,
  runWithPythonOracle,
} from "../../tooling/python-oracle.ts";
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

function parseNoteLines(raw: string): string[] {
  if (!raw.endsWith("\n")) {
    throw new Error("python3 oracle output must end with a trailing newline");
  }
  const lines = raw.slice(0, -1).split("\n");
  validateNoteLines(lines);
  return lines;
}

function validateNoteLines(lines: string[]): void {
  if (
    lines.length === 0 ||
    !lines.every(
      (line) => line.startsWith("advisory: ") || line.startsWith("note: ") || line.startsWith("… "),
    )
  ) {
    throw new Error("python3 oracle returned unexpected note line format");
  }
}

let cachedPythonRaw: string | undefined;

function pythonNoteOutput(notes: string[]): string {
  cachedPythonRaw ??= runPythonOracle(
    [
      "-I",
      "-c",
      "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_core; print(*orch_core._note_lines(json.load(sys.stdin)), sep='\\n')",
      SCRIPTS_DIR,
    ],
    { input: JSON.stringify(notes) },
  );
  return cachedPythonRaw;
}

void test("compact note output matches frozen golden fixture", () => {
  const expected = readOrUpdateGolden(GOLDEN_PATH, () => parseNoteLines(pythonNoteOutput(NOTES)), {
    validate: validateNoteLines,
  });
  assert.deepStrictEqual(noteLines([], NOTES), expected);
});

void test("compact note output matches live Python oracle byte for byte", (t) => {
  return runWithPythonOracle(t, () => {
    const expected = readOrUpdateGolden(
      GOLDEN_PATH,
      () => parseNoteLines(pythonNoteOutput(NOTES)),
      { validate: validateNoteLines },
    );
    const raw = pythonNoteOutput(NOTES);
    assert.strictEqual(raw, `${expected.join("\n")}\n`);
    assert.strictEqual(`${noteLines([], NOTES).join("\n")}\n`, raw);
  });
});
