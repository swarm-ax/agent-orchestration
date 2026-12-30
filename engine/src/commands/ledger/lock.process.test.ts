import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";

import { deadline, streams } from "../../index-store/locks.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { c, runCases, rx, sel } from "./harness.process.test.ts";
import { appendLine, LEDGER_LOCK, ROTATE_BYTES } from "./store.ts";

// The lock both runtimes hold on `<ledger>.write.lock.sqlite` while they append to the ledger.
const NOW = ["--now", "2026-03-04T05:06:07Z"];
const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);

function sandbox(t: TestContext): string {
  const dir = mkdtempSync(`${tmpdir()}/ledger-lock-`);
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const mutations = new URL("./entry.ts", import.meta.url).href;
const ops = new URL("../ops/entry.ts", import.meta.url).href;

// The index store holds `<ledger>.lock.sqlite` and `<ledger>.usage.lock.sqlite` while a Python
// writer holds the ledger locks, so a writer lock with one of those names would block itself.
await test("the writer locks and the index stream locks are different files", (t) => {
  const real = `${sandbox(t)}/ledger.jsonl`;
  const both = [holdLockDb(real + LEDGER_LOCK), holdLockDb(`${real}.usage.jsonl${LEDGER_LOCK}`)];
  assert.equal(
    streams(real, deadline({ timeout: 5_000, min: 1_000, max: 2_000 }), () => "inside"),
    "inside",
  );
  for (const held of both) held.release();
});

await test("log and usage from both runtimes on one ledger lose and repeat no row", async (t) => {
  const dir = sandbox(t);
  const count = 32;
  // `log` in the engine needs the assets file absent and `usage` needs it present.
  writeFileSync(`${dir}/usage.yaml`, "preferences:\n  ledger:\n    usage_enabled: true\n");
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: `${dir}/assets.yaml`,
    AO_HOST_ID: "h",
    _AO_HANDED_OFF: "1",
  };
  const argsOf = (index: number): string[] =>
    index % 2 === 0
      ? `log --event select --repo r --complexity standard --risk low --provider p --model m${index} --effort low --role reviewer`
          .split(" ")
          .concat(NOW)
      : `usage --from manual --run-id u${index} --role reviewer --assets usage.yaml --ledger ledger.jsonl`
          .split(" ")
          .concat(NOW);
  const code = `import { runLedgerMutation } from ${JSON.stringify(mutations)};
import { runOpsCommand } from ${JSON.stringify(ops)};
const [command, ...argv] = process.argv.slice(1);
const ctx = { cwd: process.cwd(), env: process.env, skillVersion: "1.0.0", assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS };
const got = command === "log" ? runLedgerMutation(command, argv, ctx) : runOpsCommand(command, argv, ctx);
if (got.status !== "handled" || got.exitCode !== 0) { console.error(JSON.stringify(got)); process.exit(1); }`;
  const children = Array.from({ length: count }, (_, index) =>
    spawn(
      index % 4 < 2 ? process.execPath : "python3",
      index % 4 < 2
        ? ["--input-type=module", "-e", code, "--", ...argsOf(index)]
        : ["-B", orch.pathname, ...argsOf(index)],
      { cwd: dir, env, stdio: ["ignore", "ignore", "inherit"] },
    ),
  );
  assert.deepEqual(
    await Promise.all(
      children.map(
        (child) => new Promise((done, fail) => child.once("error", fail).once("exit", done)),
      ),
    ),
    children.map(() => 0),
  );
  const rows = readFileSync(`${dir}/ledger.jsonl`, "utf8")
    .trimEnd()
    .split("\n")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
  assert.equal(rows.length, count);
  const named = (event: string, key: string): number =>
    new Set(rows.filter((row) => row.event === event).map((row) => row[key])).size;
  assert.deepEqual([named("select", "model"), named("usage", "run_key")], [16, 16]);
  assert.equal(lstatSync(`${dir}/ledger.jsonl${LEDGER_LOCK}`).mode & 0o777, 0o600);
  assert.equal(existsSync(`${dir}/ledger.jsonl.lock`), false, "nothing takes the old lock");
});

await test("a release that fails after the row is written neither throws nor repeats the row", (t) => {
  const real = `${sandbox(t)}/ledger.jsonl`;
  const before = readdirSync("/proc/self/fd").length;
  const close = t.mock.method(DatabaseSync.prototype, "close", function (this: DatabaseSync) {
    close.mock.restore();
    this.close();
    throw new Error("close failed");
  });
  appendLine(real, "{}\n", true, undefined, undefined, ROTATE_BYTES);
  assert.equal(readFileSync(real, "utf8"), "{}\n");
  assert.equal(readdirSync("/proc/self/fd").length, before);
  holdLockDb(real + LEDGER_LOCK).release();
});

await runCases([
  c("rotation after the last 16-digit archive matches Python", [sel()], {
    home: {
      "assets.yaml": "preferences:\n  ledger:\n    rotate_bytes: 1\n",
      "ledger.jsonl": "{}\n",
      "ledger.jsonl.archive-9999999999999999": "",
    },
    has: rx`"event":"select"`,
  }),
]);

await test("an invalid rollup index defers rotation and leaves the full ledger in place", (t) => {
  const dir = sandbox(t);
  const real = `${dir}/ledger.jsonl`;
  writeFileSync(real, "{}\n");
  writeFileSync(real + ".rollup", "");
  assert.throws(() => appendLine(real, "{}\n", true, undefined, undefined, 1), {
    message: "invalid ledger rollup index",
  });
  assert.equal(readFileSync(real, "utf8"), "{}\n");
  assert.deepEqual(readdirSync(dir).sort(), [
    "ledger.jsonl",
    "ledger.jsonl.rollup",
    "ledger.jsonl.write.lock.sqlite",
  ]);
});
