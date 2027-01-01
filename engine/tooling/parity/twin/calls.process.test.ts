// #617 twin replay T3a: reading a Codex cell takes time in line with its length, so a long object
// before a call cannot stall the extraction.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../process-timeout.fixture.ts";

const CALLS = join(import.meta.dirname, "calls.ts");

void test("a cell with many entries before its call is read at once", () => {
  const top = mkdtempSync(join(tmpdir(), "ao-twin-calls-"));
  try {
    const at = "2026-12-24T01:00:00.000Z";
    const entries = Array.from({ length: 40 }, (_, key) => `k${key}: ${key},`).join(" ");
    const input = `x({ ${entries} }) ; tools.exec_command({ cmd: "scripts/orch a" })`;
    writeFileSync(
      join(top, "c.jsonl"),
      [
        JSON.stringify({ timestamp: at, type: "turn_context", payload: { cwd: "/t" } }),
        JSON.stringify({
          timestamp: at,
          type: "response_item",
          payload: { type: "custom_tool_call", input },
        }),
      ].join("\n"),
    );
    const script = `import { extract } from ${JSON.stringify(CALLS)};
const { calls } = extract([${JSON.stringify(top)}], Date.parse("2026-12-24T00:00:00Z"), "/h");
process.stdout.write(JSON.stringify(calls.map(({ argv, cwd }) => [argv, cwd])));`;
    const done = spawnSync(process.execPath, ["--input-type=module", "-e", script], {
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(done.status, 0, "the extraction ends within its time limit");
    assert.deepEqual(JSON.parse(done.stdout), [[["a"], "/t"]]);
  } finally {
    rmSync(top, { recursive: true, force: true });
  }
});
