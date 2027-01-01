import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test, type TestContext } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const scripts = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts", import.meta.url),
);
const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const native = process.env.AO_STATUS_NATIVE_BIN;
const now = "2026-01-02T01:02:03+00:00";
const initial = "version: 1\nproviders:\n  - id: alpha\n    status: ok\n";
const lockHolder = String.raw`
from datetime import datetime
import sys
sys.path.insert(0, sys.argv[1])
import orch
from orch_assets_edit import _assets_edit

with _assets_edit(orch, sys.argv[2], datetime.fromisoformat(sys.argv[3])) as lines:
    print("locked", flush=True)
    if sys.stdin.readline() == "write\n":
        lines.extend(["  - id: beta", "    status: ok"])
`;

async function holdPythonLock(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "ao-status-mixed-lock-"));
  const file = join(home, "assets.yaml");
  writeFileSync(file, initial);
  const holder = spawn("python3", ["-I", "-B", "-c", lockHolder, scripts, file, now], {
    env: { PATH: process.env.PATH, HOME: home },
  });
  const closed = once(holder, "close");
  let stderr = "";
  holder.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
  const lines = createInterface({ input: holder.stdout });
  t.after(async () => {
    lines.close();
    holder.kill();
    await closed.catch(() => undefined);
    rmSync(home, { recursive: true, force: true });
  });
  const first = await Promise.race([
    lines[Symbol.asyncIterator]().next(),
    setTimeout(10_000, { value: "readiness timed out", done: true }, { ref: false }),
  ]);
  assert.equal(first.value, "locked", stderr);
  assert.equal(readFileSync(file, "utf8"), initial);
  return { home, file, holder, closed };
}

const executable = native ?? process.execPath;
const args = (file: string) => [
  ...(native === undefined ? [cli] : []),
  "status",
  "alpha",
  "low",
  "--assets",
  file,
  "--now",
  now,
];
const env = (home: string, seconds: string) => ({
  HOME: home,
  PATH: "",
  AO_ENGINE: "ts",
  AO_ASSETS_LOCK_WAIT_SECONDS: seconds,
});
const flavor = native === undefined ? "Node CLI" : "native binary";

await test(
  `${flavor} status waits for Python's assets edit and preserves both writes`,
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    const { home, file, holder, closed } = await holdPythonLock(t);
    const status = spawn(executable, args(file), {
      env: env(home, "10"),
      stdio: ["ignore", "pipe", "pipe"],
    });
    const done = once(status, "close");
    t.after(async () => {
      status.kill();
      await done.catch(() => undefined);
    });
    let stdout = "";
    let stderr = "";
    status.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    status.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    const waiting = Symbol("waiting");
    const holdMs = native === undefined ? 2_000 : 350;
    assert.equal(await Promise.race([done, setTimeout(holdMs, waiting)]), waiting, stderr);
    assert.equal(readFileSync(file, "utf8"), initial);
    holder.stdin.end("write\n");
    assert.deepEqual(await closed, [0, null]);
    assert.deepEqual(await done, [0, null], stderr);
    assert.equal(stdout, "ok: alpha: low\n");
    assert.equal(stderr, "");
    assert.equal(
      readFileSync(file, "utf8"),
      "version: 1\nupdated: 2026-01-02T01:02:03+00:00\nproviders:\n  - id: alpha\n    status: low\n  - id: beta\n    status: ok\n",
    );
  },
);

await test(
  `${flavor} status times out under Python's assets lock without writing`,
  { timeout: PROCESS_HANG_TIMEOUT_MS },
  async (t) => {
    const { home, file, holder, closed } = await holdPythonLock(t);
    const status = spawnSync(executable, args(file), {
      env: env(home, "0.2"),
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.ifError(status.error);
    assert.equal(status.status, 1, status.stderr);
    assert.equal(status.stderr, "");
    assert.equal(
      status.stdout,
      `action: another orch call is changing ${file}; rerun orch.py status alpha low --assets ${file} --now ${now} when it finishes\n`,
    );
    assert.equal(readFileSync(file, "utf8"), initial);
    holder.stdin.end();
    assert.deepEqual(await closed, [0, null]);
    assert.equal(readFileSync(file, "utf8"), initial);
  },
);
