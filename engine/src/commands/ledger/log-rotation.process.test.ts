// `log` reads the ledger before it takes the writers' lock. Another writer holds that lock here
// and changes the ledger while the port waits for it: the port must then defer without a row.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";

import type { CommandResult } from "../shared/result.ts";
import { runLedgerMutation } from "./entry.ts";

const ARCHIVE = ".archive-0000000000000001";
const SELECTED = `${JSON.stringify({ ts: "2025-01-01T00:00:00+00:00", event: "select", repo: "r", ref: "item", role: "reviewer", provider: "openai", complexity: "trivial", risk: "low", model: "gpt", effort: "low" })}\n`;
const lockDb = new URL("../shared/lock-db.ts", import.meta.url).href;
/** The other writer: it takes the lock, says so, changes the ledger and lets go. */
const WRITER = `import { renameSync, writeFileSync } from "node:fs";
import { holdLockDb } from ${JSON.stringify(lockDb)};
const [real, change] = process.argv.slice(1);
const held = holdLockDb(real + ".write.lock.sqlite");
console.log("locked");
Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 750);
if (change === ${JSON.stringify(ARCHIVE)}) {
  renameSync(real, real + change);
  writeFileSync(real, "");
} else writeFileSync(real + change, "");
held.release();`;

const words = (text: string): string[] => text.split(" ");
const NOW = "--now 2026-01-01T00:00:00+00:00";
const COMPLETE = words(`--outcome ok --repo r --role reviewer --ref item ${NOW}`);
const SELECT = words(
  `--repo r --role reviewer --complexity trivial --risk low --provider openai --model gpt --effort low ${NOW}`,
);
const REVERT = words(`--event revert --repo r --ref item ${NOW}`);
const FRICTION = words(`--event friction --repo r --ref item --note slow ${NOW}`);

/** Runs `log` while the other writer makes `change`; `assets` puts an empty assets file there. */
async function during(
  t: TestContext,
  change: string,
  argv: string[],
  assets: boolean,
): Promise<{ result: CommandResult; active: string; dir: string }> {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "log-rotation-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "ledger.jsonl");
  const assetsPath = join(dir, "assets.yaml");
  writeFileSync(ledger, SELECTED);
  if (assets) writeFileSync(assetsPath, "{}\n");
  const writer = spawn(
    process.execPath,
    ["--input-type=module", "-e", WRITER, "--", ledger, change],
    { stdio: ["ignore", "pipe", "inherit"] },
  );
  const exited = once(writer, "exit");
  await once(writer.stdout, "data");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    AO_HOST_ID: "h",
  };
  const ctx = { cwd: dir, assetsPath, env, skillVersion: "1.0.0" };
  const result = runLedgerMutation("log", argv, ctx);
  assert.deepEqual(await exited, [0, null]);
  return { result, active: readFileSync(ledger, "utf8"), dir };
}

const rotatedAway = { status: "defer", reason: "rotated ledger segments" };

for (const [name, argv, assets] of [
  ["a complete beside assets", COMPLETE, true],
  ["a complete without assets", COMPLETE, false],
  ["a select beside assets", SELECT, true],
  ["a revert", REVERT, false],
  ["friction with default classes", FRICTION, false],
] as const) {
  await test(`${name} defers when the ledger rotates while it waits for the lock`, async (t) => {
    const { result, active, dir } = await during(t, ARCHIVE, [...argv], assets);
    assert.deepEqual(result, rotatedAway);
    assert.equal(active, "", "no row after the rotation");
    assert.equal(readFileSync(join(dir, `ledger.jsonl${ARCHIVE}`), "utf8"), SELECTED);
  });
}

for (const [change, reason] of [
  [".rollup", "rotated ledger segments"],
  [".rollup-0000000000000001", "rotated ledger segments"],
  [".order", "split or ordered ledger"],
] as const) {
  await test(`a complete defers when ${change} appears while it waits for the lock`, async (t) => {
    const { result, active } = await during(t, change, COMPLETE, true);
    assert.deepEqual(result, { status: "defer", reason });
    assert.equal(active, SELECTED);
  });
}

await test("a select with --repo and no assets still writes beside a new archive", async (t) => {
  const { result, active } = await during(t, ARCHIVE, SELECT, false);
  assert.equal(result.status, "handled");
  assert.equal(active.split("\n").length, 2, "one row in the new active file");
});
