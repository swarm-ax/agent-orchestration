import assert from "node:assert/strict";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import {
  decodeUtf8Strict,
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

function decodeNoteLines(raw: Buffer): string[] {
  cachedRaw = raw;
  const text = decodeUtf8Strict(raw);
  if (!text.endsWith("\n")) {
    throw new Error("python3 oracle output must end with a trailing newline");
  }
  return text.slice(0, -1).split("\n");
}

function validateAgainstTs(lines: string[]): void {
  const expected = noteLines([], NOTES);
  assert.deepStrictEqual(lines, expected);
}

function loadGolden(): string[] {
  cachedGolden ??= readOrUpdateGolden(
    GOLDEN_PATH,
    { args: ORACLE_ARGS, input: ORACLE_INPUT, decode: decodeNoteLines },
    { validate: validateAgainstTs },
  );
  return cachedGolden;
}

void test("compact note output matches frozen golden fixture", () => {
  assert.deepStrictEqual(noteLines([], NOTES), loadGolden());
});

void test("compact note output matches live Python oracle byte for byte", (t) => {
  return runWithPythonOracle(t, () => {
    const expected = loadGolden();
    cachedRaw ??= runPythonOracle(ORACLE_ARGS, { input: ORACLE_INPUT });
    const serialized = Buffer.from(`${expected.join("\n")}\n`, "utf8");
    assert.deepStrictEqual(cachedRaw, serialized);
    assert.deepStrictEqual(Buffer.from(`${noteLines([], NOTES).join("\n")}\n`, "utf8"), cachedRaw);
  });
});
