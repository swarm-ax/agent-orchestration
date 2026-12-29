import { lstatSync, mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { fileURLToPath } from "node:url";

import { assertCleanGoldenText, decodeUtf8Strict, runPythonOracle } from "./python-oracle.ts";

const SCRIPTS_DIR = fileURLToPath(
  new URL("../../skills/agent-orchestration/scripts/", import.meta.url),
);

const CASES = new Map<string, { fixture: string; args: string[]; input: string }>([
  [
    "rank-notes",
    {
      fixture: fileURLToPath(
        new URL("../src/commands-routing/fixtures/rank-notes.golden.json", import.meta.url),
      ),
      args: [
        "-I",
        "-c",
        "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_core; print(*orch_core._note_lines(json.load(sys.stdin)), sep='\\n')",
        SCRIPTS_DIR,
      ],
      input: JSON.stringify([
        ...Array.from({ length: 12 }, (_, i) => `pool${i}:offer: provider exhausted`),
        "pool0:second: provider exhausted",
        "advisory: quota pacing near reset: extra detail",
        ": empty label",
        "standalone",
        ...Array.from({ length: 9 }, (_, i) => `pool: reason ${i}`),
      ]),
    },
  ],
]);

if (Object.hasOwn(process.env, "CI")) {
  throw new Error("regen-golden.ts is forbidden when CI is set");
}
const name = process.argv[2] ?? "";
const entry = CASES.get(name);
if (entry === undefined) {
  throw new Error(`unknown golden case: ${name || "(missing)"}`);
}
try {
  if (lstatSync(entry.fixture).isSymbolicLink()) {
    throw new Error(`refusing to overwrite symlink fixture: ${entry.fixture}`);
  }
} catch (error) {
  if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
}
const text = decodeUtf8Strict(runPythonOracle(entry.args, { input: entry.input }));
if (!text.endsWith("\n")) {
  throw new Error("python3 oracle output must end with a trailing newline");
}
const json = `${JSON.stringify(text.slice(0, -1).split("\n"), null, 2)}\n`;
assertCleanGoldenText(json);
mkdirSync(dirname(entry.fixture), { recursive: true });
writeFileSync(entry.fixture, json, "utf8");
