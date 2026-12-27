import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";

import { noteLines } from "./rank.ts";

void test("compact note output matches Python byte for byte", () => {
  const notes = [
    ...Array.from({ length: 12 }, (_, i) => `pool${i}:offer: provider exhausted`),
    "pool0:second: provider exhausted",
    "advisory: quota pacing near reset: extra detail",
    ": empty label",
    "standalone",
    ...Array.from({ length: 9 }, (_, i) => `pool: reason ${i}`),
  ];
  const scripts = new URL("../../../skills/agent-orchestration/scripts/", import.meta.url).pathname;
  const python = execFileSync(
    "python3",
    [
      "-I",
      "-c",
      "import json, sys; sys.path.insert(0, sys.argv[1]); import orch_core; print(*orch_core._note_lines(json.load(sys.stdin)), sep='\\n')",
      scripts,
    ],
    { encoding: "utf8", input: JSON.stringify(notes) },
  );
  assert.equal(noteLines([], notes).join("\n") + "\n", python);
});
