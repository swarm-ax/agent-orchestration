import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

await test("a named pipe as --baseline is refused instead of blocking the CLI", () => {
  const fifo = join(mkdtempSync(join(tmpdir(), "evals-fifo-")), "baseline.json");
  execFileSync("mkfifo", [fifo]);
  const run = spawnSync(process.execPath, [cli, "--baseline", fifo, "--timeout-ms", "1"], {
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(run.status, 2);
  assert.ok(run.stderr.includes("action: "));
});
