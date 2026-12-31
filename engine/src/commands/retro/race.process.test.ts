// Another writer acting while `--release` or `--upstream` reads: a rotation between opening the
// ledger and listing its archives, or a row appended once the retro lock exists. Python reads again;
// a row that needs Python's decoder is left to Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { appendFileSync, existsSync, renameSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import test, { type TestContext } from "node:test";

import {
  ARCHIVE,
  BOUND,
  HELD,
  lines,
  LIVE,
  NOW,
  ORACLE,
  port,
  RELEASE,
  sandbox,
  segmentsOf,
  UPSTREAM,
  type Box,
} from "./stream-helpers.test.ts";

/** Runs `act` once, inside the first listing of the ledger folder that `ready` accepts. */
function during(t: TestContext, box: Box, ready: () => boolean, act: () => void): () => boolean {
  const folder = fs.realpathSync(box.cfg);
  const list = fs.readdirSync;
  let done = false;
  t.mock.method(fs, "readdirSync", (...args: Parameters<typeof list>) => {
    if (!done && args[0] === folder && ready()) {
      done = true;
      act();
    }
    return list(...args);
  });
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    fs.rmSync(box.root, { recursive: true, force: true });
  });
  return () => done;
}

const locked = (box: Box) => (): boolean => existsSync(`${box.cfg}/ledger.jsonl.retro.lock.sqlite`);

function rotate(box: Box): void {
  renameSync(`${box.cfg}/ledger.jsonl`, `${box.cfg}/${ARCHIVE}`);
  writeFileSync(`${box.cfg}/ledger.jsonl`, "");
}

function oracle(t: TestContext, box: Box, argv: string[]) {
  t.after(() => fs.rmSync(box.root, { recursive: true, force: true }));
  const run = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
    cwd: box.work,
    env: box.env,
    encoding: "utf8",
    timeout: 60_000,
  });
  return { exitCode: run.status, stdout: run.stdout, stderr: run.stderr };
}

const SEEDS: [string[], string][] = [
  [RELEASE, HELD],
  [UPSTREAM, BOUND],
];
const moments = [
  ["before the lock", () => () => true],
  ["under the lock", locked],
] as const;

for (const [argv, seed] of SEEDS)
  for (const [moment, ready] of moments)
    void test(`a rotation ${moment} is read again (${String(argv.at(-1))})`, (t) => {
      const box = sandbox({ "ledger.jsonl": seed });
      const ran = during(t, box, ready(box), () => rotate(box));
      const result = port(box, argv);
      assert.ok(ran(), "nothing rotated");
      assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
      const real = sandbox({ [ARCHIVE]: seed, "ledger.jsonl": "" });
      const { exitCode, stdout, stderr } = result;
      assert.deepEqual({ exitCode, stdout, stderr }, oracle(t, real, [...argv, "--now", NOW]));
      assert.deepEqual(segmentsOf(box.cfg), segmentsOf(real.cfg));
    });

const UNMODELED = '{"event":"dispatch","repo":"demo","ref":"9","n":NaN}\n';
const OTHER = lines({ ts: LIVE, event: "friction", repo: "demo" }).replace("}", ',"n":NaN}');

for (const [argv, seed] of SEEDS) {
  void test(`another event's NaN row under the lock is skipped (${String(argv.at(-1))})`, (t) => {
    const box = sandbox({ "ledger.jsonl": seed });
    const ran = during(t, box, locked(box), () => appendFileSync(`${box.cfg}/ledger.jsonl`, OTHER));
    const result = port(box, argv);
    assert.ok(ran(), "nothing appended");
    const real = sandbox({ "ledger.jsonl": seed + OTHER });
    assert.ok(result.status === "handled", result.status === "defer" ? result.reason : "");
    const { exitCode, stdout, stderr } = result;
    assert.deepEqual({ exitCode, stdout, stderr }, oracle(t, real, [...argv, "--now", NOW]));
  });
}

/** A reservation row as `orch.py retro-check --dispatch` itself writes it. */
function dispatched(claim: string): string {
  const box = sandbox({ "ledger.jsonl": "" });
  try {
    const argv = ["--repo", "demo", "--dispatch", "9", "--claim", claim, "--now", LIVE];
    const run = spawnSync("python3", [ORACLE, "retro-check", ...argv], {
      cwd: box.work,
      env: box.env,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.equal(run.status, 0, run.stdout + run.stderr);
    return fs.readFileSync(`${box.cfg}/ledger.jsonl`, "utf8");
  } finally {
    fs.rmSync(box.root, { recursive: true, force: true });
  }
}

// Valid JSON that the port leaves to Python: 200 opening brackets, here inside the claim.
const DEEP = dispatched("[".repeat(200));
const LATE: [string, string[], string, () => string][] = [
  ["a NaN row", RELEASE, HELD, () => UNMODELED],
  ["a row orch.py dispatched", RELEASE, HELD, () => DEEP],
  ["a row orch.py dispatched", UPSTREAM, BOUND, () => DEEP],
  ["a NaN row", UPSTREAM, BOUND, () => '{"event":"retro","repo":"demo","n":NaN}\n'],
  ["a rounded integer", RELEASE, HELD, () => HELD.replace("{", '{"n":9007199254740993,')],
];
for (const [name, argv, seed, late] of LATE)
  void test(`${name} under the lock is left to Python (${String(argv.at(-1))})`, (t) => {
    const box = sandbox({ "ledger.jsonl": seed });
    const ran = during(t, box, locked(box), () =>
      appendFileSync(`${box.cfg}/ledger.jsonl`, late()),
    );
    const result = port(box, argv);
    assert.ok(ran(), "nothing appended");
    assert.equal(result.status, "defer");
    assert.equal(fs.readFileSync(`${box.cfg}/ledger.jsonl`, "utf8"), seed + late());
    // What the router runs next, over the tree the port left.
    const real = sandbox({ "ledger.jsonl": seed + late() });
    const after = oracle(t, box, [...argv, "--now", NOW]);
    assert.deepEqual(after, oracle(t, real, [...argv, "--now", NOW]));
    assert.equal(after.exitCode, 0);
    assert.deepEqual(segmentsOf(box.cfg), segmentsOf(real.cfg));
  });
