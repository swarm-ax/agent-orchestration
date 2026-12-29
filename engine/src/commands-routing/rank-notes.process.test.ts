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
const ORACLE_ARGS = [
  "-I",
  "-c",
  "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_core; print(*orch_core._note_lines(json.load(sys.stdin)), sep='\\n')",
  SCRIPTS_DIR,
];
const ORACLE_INPUT = JSON.stringify(NOTES);

let cachedGolden: string[] | undefined;
let cachedRaw: Buffer | undefined;

function validateNoteOutput(lines: string[], raw: Buffer): void {
  cachedRaw = raw;
  const expected = noteLines([], NOTES);
  assert.deepStrictEqual(raw, Buffer.from(`${expected.join("\n")}\n`, "utf8"));
  assert.deepStrictEqual(lines, expected);
}

async function loadGolden(): Promise<string[]> {
  cachedGolden ??= await readOrUpdateGolden<string[]>(
    GOLDEN_PATH,
    { args: ORACLE_ARGS, input: ORACLE_INPUT, format: "lines" },
    { validate: validateNoteOutput },
  );
  return cachedGolden;
}

void test("compact note output matches frozen golden fixture", async () => {
  assert.deepStrictEqual(noteLines([], NOTES), await loadGolden());
});

void test("compact note output matches live Python oracle byte for byte", async (t) => {
  await runWithPythonOracle(t, async () => {
    const expected = await loadGolden();
    cachedRaw ??= await runPythonOracle(ORACLE_ARGS, { input: ORACLE_INPUT });
    const serialized = Buffer.from(`${expected.join("\n")}\n`, "utf8");
    assert.deepStrictEqual(cachedRaw, serialized);
    assert.deepStrictEqual(Buffer.from(`${noteLines([], NOTES).join("\n")}\n`, "utf8"), cachedRaw);
  });
});
