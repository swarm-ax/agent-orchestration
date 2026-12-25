// Many processes of both runtimes append to one ledger across several rotations, while this process
// reads it. Everyone queues behind a lock held here, with the active file already full, so the first
// writer rotates and the rest contend for the files that follow.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { holdLockDb } from "../shared/lock-db.ts";
import { guarded, handled } from "../shared/result.ts";
import { ledgerLines } from "./reader.ts";

/** The writers' lock name both runtimes must agree on. */
const LEDGER_LOCK = ".write.lock.sqlite";
const LIMIT = 1500;
const WRITERS = 16;
const ROWS = 5;
const orch = new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const mutations = new URL("./entry.ts", import.meta.url).href;
const ENGINE = `import { runLedgerMutation } from ${JSON.stringify(mutations)};
const [rows, ...argv] = process.argv.slice(1);
const ctx = { cwd: process.cwd(), env: process.env, skillVersion: "1.0.0", assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS };
console.log("ready");
for (let row = 0; row < Number(rows); row++) {
  const got = runLedgerMutation("log", argv.map((word) => word.replace("ROW", String(row))), ctx);
  if (got.status !== "handled" || got.exitCode !== 0) { console.error(JSON.stringify(got)); process.exit(1); }
}`;
const PYTHON = `import subprocess, sys
rows, orch, *argv = sys.argv[1:]
print("ready", flush=True)
for row in range(int(rows)):
    subprocess.run([sys.executable, "-B", orch, "log", *(word.replace("ROW", str(row)) for word in argv)],
                   check=True, stdout=subprocess.DEVNULL)`;

const modelsOf = (lines: readonly string[]): string[] =>
  lines.filter((line) => line !== "").map((line) => (JSON.parse(line) as { model: string }).model);

/** One read of the live ledger, or `undefined` when it defers to Python. */
function snapshot(real: string): string[] | undefined {
  const got = guarded(() => handled(0, modelsOf([...ledgerLines(real)].map((line) => line.text))));
  return got.status === "handled" ? got.stdout.split("\n").slice(0, -1) : undefined;
}

await test("writers of both runtimes lose, repeat and misplace no row across rotations", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "rotation-")));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const real = join(dir, "ledger.jsonl");
  const assets = join(dir, "assets.yaml");
  writeFileSync(assets, `preferences:\n  ledger:\n    rotate_bytes: ${LIMIT}\n`);
  const seed = JSON.stringify({ event: "seed", model: "seed", pad: "x".repeat(LIMIT) }) + "\n";
  writeFileSync(real, seed);
  const env = {
    PATH: process.env.PATH,
    HOME: dir,
    AGENT_ORCHESTRATION_ASSETS: assets,
    AO_HOST_ID: "h",
    _AO_HANDED_OFF: "1",
  };
  const held = holdLockDb(real + LEDGER_LOCK);
  const writers = Array.from({ length: WRITERS }, (_, at) => {
    const argv =
      `--event select --repo r --complexity standard --risk low --provider p --model w${at}-ROW --effort low --role reviewer --now 2026-03-04T05:06:07Z`.split(
        " ",
      );
    return at % 4 === 0
      ? spawn("python3", ["-c", PYTHON, String(ROWS), orch.pathname, ...argv], {
          cwd: dir,
          env,
          stdio: ["ignore", "pipe", "inherit"],
        })
      : spawn(
          process.execPath,
          ["--input-type=module", "-e", ENGINE, "--", String(ROWS), ...argv],
          {
            cwd: dir,
            env,
            stdio: ["ignore", "pipe", "inherit"],
          },
        );
  });
  const exits = Promise.all(writers.map((child) => once(child, "exit")));
  await Promise.all(writers.map((child) => once(child.stdout, "data")));
  assert.equal(readFileSync(real, "utf8"), seed, "nobody writes or rotates without the lock");
  assert.deepEqual(snapshot(real), ["seed"], "a reader takes no lock");
  held.release();

  let seen: string[] = ["seed"];
  let reads = 0;
  while (writers.some((child) => child.exitCode === null && child.signalCode === null)) {
    const now = snapshot(real);
    if (now !== undefined) {
      assert.deepEqual(now.slice(0, seen.length), seen, "a read only ever adds rows at the end");
      seen = now;
      reads++;
    }
    await new Promise((next) => setTimeout(next, 2));
  }
  assert.deepEqual(
    await exits,
    writers.map(() => [0, null]),
  );
  assert.ok(reads > 0, "the reader answered while the writers ran");

  const archives = readdirSync(dir)
    .filter((name) => name.startsWith("ledger.jsonl.archive-"))
    .sort();
  assert.ok(archives.length >= 10, `${archives.length} rotations`);
  assert.deepEqual(
    archives,
    archives.map((_, at) => `ledger.jsonl.archive-${String(at + 1).padStart(16, "0")}`),
  );
  const texts = [...archives, "ledger.jsonl"].map((name) => readFileSync(join(dir, name), "utf8"));
  const expected = Array.from({ length: WRITERS * ROWS }, (_, at) => {
    return `w${Math.floor(at / ROWS)}-${at % ROWS}`;
  });
  assert.deepEqual(
    modelsOf(texts.flatMap((text) => text.split("\n"))).sort(),
    ["seed", ...expected].sort(),
  );
  assert.equal(texts[0], seed, "the first archive is the ledger as it was");
  // The last row of an archive is the one that filled it: a later write would leave it over the
  // limit without that row, and an early rotation would leave it under the limit with it.
  for (const text of texts.slice(0, -1)) {
    const last = text.lastIndexOf("\n", text.length - 2) + 1;
    assert.ok(
      text.endsWith("\n") && text.length >= LIMIT && last < LIMIT,
      `${last} ${text.length}`,
    );
  }
});
