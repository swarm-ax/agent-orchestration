// Differential tests for `defMC` in `node-compositor.ts` deduplicating writes by `keys`
// under the writers' lock (`<real>.write.lock.sqlite`), matching Python `core._append_ledger`.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { Defer } from "../review/report-text.ts";
import { reviewWriter } from "../review/review-append.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { ref, setup } from "./full-range-fixture.process.test.ts";

type Row = Record<string, unknown>;
const SCRIPTS = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const NO_ASSETS = { map: new Map(), text: "" };
const POLICY = '- Review-options: {"max_rounds":20,"chain_automatic_merges":true}\n';
const HOST_ID = "test-host-id-defmc-dedup";
const VERSION = (() => {
  const res = spawnSync(
    "python3",
    [
      "-c",
      "import sys; sys.path.insert(0, sys.argv[1]); import orch_ledger as l; print(l.installed_skill_version())",
      SCRIPTS,
    ],
    { encoding: "utf8" },
  );
  return res.stdout.trim();
})();

const PY_APPEND = `
import json, sys
sys.path.insert(0, sys.argv[1])
import orch_core as core
path, row_json, keys_json = sys.argv[2], sys.argv[3], sys.argv[4]
row = json.loads(row_json)
keys = tuple(json.loads(keys_json))
ok = core._append_ledger(path, row, keys)
print(json.dumps({"appended": ok}))
`;

function tempEnv(t: TestContext) {
  const base = process.env["TMPDIR"] ?? "/tmp";
  const dir = mkdtempSync(join(base, "defmc-dedup-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const state = join(dir, "state");
  mkdirSync(state, { recursive: true });
  const env: Record<string, string> = {
    ...(process.env as Record<string, string>),
    XDG_STATE_HOME: state,
    AO_HOST_ID: HOST_ID,
    AO_NO_DAEMON: "1",
    AO_ENGINE: "python",
  };
  return { dir, env };
}

function readRows(path: string): Row[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .flatMap((line) => {
      try {
        const parsed = JSON.parse(line) as unknown;
        return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
          ? [Object.fromEntries(Object.entries(parsed))]
          : [];
      } catch {
        return [];
      }
    });
}

function stripKey(rows: readonly Row[]): Row[] {
  return rows.map(({ idempotency_key: _key, ...rest }) => rest);
}

function pyAppend(
  path: string,
  row: Row,
  keys: readonly string[],
  env: Readonly<Record<string, string>>,
): { status: number | null; stdout: string; stderr: string } {
  const res = spawnSync(
    "python3",
    ["-c", PY_APPEND, SCRIPTS, path, JSON.stringify(row), JSON.stringify(keys)],
    { env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function tsAppend(
  path: string,
  row: Row,
  keys: readonly string[],
  env: Readonly<Record<string, string>>,
): string | undefined {
  return reviewWriter(path, NO_ASSETS, {
    env,
    skillVersion: VERSION,
    dedupKeys: keys,
  })(row, () => undefined);
}

function chainEntry(overrides: Row = {}): Row {
  return {
    event: "merge-review-chain",
    repo: "demo",
    ref,
    head: "b".repeat(40),
    merges: ["a".repeat(40)],
    review_run: true,
    resolution_run: false,
    ...overrides,
  };
}

function mergeFixture(t: TestContext) {
  const fx = setup(t, POLICY);
  fx.git("checkout", "-q", "--detach", fx.base);
  const b1 = fx.commit("up1.txt");
  fx.git("checkout", "-q", "--detach", fx.head);
  fx.git("merge", "-q", "--no-ff", b1, "-m", "merge b1");
  const m1 = fx.git("rev-parse", "HEAD");
  fx.git("update-ref", "refs/remotes/origin/main", b1);
  const forgePath = fx.args[fx.args.indexOf("--forge-state") + 1];
  assert.ok(forgePath !== undefined);
  writeFileSync(
    forgePath,
    JSON.stringify({
      repo: "github.com/org/demo",
      target: ref,
      base: b1,
      head: m1,
      base_ref: "main",
      draft: false,
      merge_queue: false,
    }),
  );
  const env = { ...fx.env, AO_HOST_ID: HOST_ID };
  const runLand = () => landCheckCmd(fx.args, { env, cwd: fx.repo });
  return { ...fx, env, b1, m1, runLand };
}

function chainRows(path: string): Row[] {
  return readRows(path).filter((row) => row["event"] === "merge-review-chain");
}

void test("land-check retry with a later timestamp deduplicates merge-review-chain like Python", async (t) => {
  const fx = mergeFixture(t);
  writeFileSync(fx.ledger, JSON.stringify(fx.first) + "\n");
  const first = fx.runLand();
  assert.equal(first.status, "handled");
  assert.equal(first.exitCode, 0, first.stdout + first.stderr);
  assert.equal(chainRows(fx.ledger).length, 1);
  // Advance wall clock by >1s so isoSec(now) emits a distinct ts on the retry.
  await new Promise((r) => setTimeout(r, 1100));
  const second = fx.runLand();
  assert.equal(second.status, "handled");
  assert.equal(second.exitCode, 0, second.stdout + second.stderr);
  const tsChains = chainRows(fx.ledger);
  assert.equal(
    tsChains.length,
    1,
    `expected 1 merge-review-chain row on retry, got ${tsChains.length}: ${JSON.stringify(tsChains)}`,
  );

  // Differential check: replay the exact same entry twice through Python core._append_ledger.
  const pyLedger = join(dirname(fx.ledger), "py-ledger.jsonl");
  const firstChain = tsChains[0];
  assert.ok(firstChain !== undefined);
  const { ts, host_id: _h, idempotency_key: _k, skill_version: _v, ...entry } = firstChain;
  const keys = Object.keys(entry).filter((k) => k !== "ref_identity");
  const p1 = pyAppend(pyLedger, { ...entry, ts }, keys, fx.env);
  const p2 = pyAppend(pyLedger, { ...entry, ts: "2027-01-01T10:05:00+00:00" }, keys, fx.env);
  assert.equal(p1.status, 0, p1.stderr);
  assert.equal(p2.status, 0, p2.stderr);
  assert.deepEqual(JSON.parse(p1.stdout), { appended: true });
  assert.deepEqual(JSON.parse(p2.stdout), { appended: false });
  const pyChains = chainRows(pyLedger);
  assert.equal(pyChains.length, 1);
  assert.deepEqual(stripKey(tsChains), stripKey(pyChains));
});

void test("differential: identical retry deduplicates for both 7d shapes (host/owner/repo#N and short#N)", (t) => {
  const { dir, env } = tempEnv(t);
  const shapes: readonly [string, Row][] = [
    ["host-review-run", chainEntry({ ref, review_run: true, resolution_run: false })],
    [
      "short-resolution-run",
      chainEntry({ ref: "demo#7", review_run: false, resolution_run: true }),
    ],
  ];
  for (const [label, entry] of shapes) {
    const keys = Object.keys(entry);
    const tsFile = join(dir, `ts-${label}.jsonl`);
    const pyFile = join(dir, `py-${label}.jsonl`);
    const r1 = { ...entry, ts: "2027-01-01T00:00:00+00:00" };
    const r2 = { ...entry, ts: "2027-01-01T00:01:00+00:00" };
    assert.equal(tsAppend(tsFile, r1, keys, env), undefined);
    assert.equal(tsAppend(tsFile, r2, keys, env), undefined);
    const p1 = pyAppend(pyFile, r1, keys, env);
    const p2 = pyAppend(pyFile, r2, keys, env);
    assert.equal(p1.status, 0, p1.stderr);
    assert.equal(p2.status, 0, p2.stderr);
    assert.deepEqual(JSON.parse(p1.stdout), { appended: true });
    assert.deepEqual(JSON.parse(p2.stdout), { appended: false });
    assert.equal(readRows(tsFile).length, 1, label);
    assert.deepEqual(stripKey(readRows(tsFile)), stripKey(readRows(pyFile)), label);
  }
});

void test("differential: retry with a distinct value for one key appends a second row", (t) => {
  const { dir, env } = tempEnv(t);
  const e1 = chainEntry({ review_run: true, resolution_run: false });
  const e2 = chainEntry({ review_run: false, resolution_run: true });
  const keys = Object.keys(e1);
  const tsFile = join(dir, "ts-distinct.jsonl");
  const pyFile = join(dir, "py-distinct.jsonl");
  const r1 = { ...e1, ts: "2027-01-01T00:00:00+00:00" };
  const r2 = { ...e2, ts: "2027-01-01T00:00:00+00:00" };
  assert.equal(tsAppend(tsFile, r1, keys, env), undefined);
  assert.equal(tsAppend(tsFile, r2, keys, env), undefined);
  assert.equal(pyAppend(pyFile, r1, keys, env).status, 0);
  assert.equal(pyAppend(pyFile, r2, keys, env).status, 0);
  assert.equal(readRows(tsFile).length, 2);
  assert.deepEqual(stripKey(readRows(tsFile)), stripKey(readRows(pyFile)));
});

void test("differential: existing row missing one of the keys matches Python semantics", (t) => {
  const { dir, env } = tempEnv(t);
  const seed = chainEntry();
  delete seed["resolution_run"];
  const seedLine = JSON.stringify({ ...seed, ts: "2027-01-01T00:00:00+00:00" }) + "\n";

  // Non-null value for missing key -> None != false -> appends 2nd row.
  const nonNull = chainEntry({ resolution_run: false });
  const tsNonNull = join(dir, "ts-missing-nonnull.jsonl");
  const pyNonNull = join(dir, "py-missing-nonnull.jsonl");
  writeFileSync(tsNonNull, seedLine);
  writeFileSync(pyNonNull, seedLine);
  const keys = Object.keys(nonNull);
  assert.equal(
    tsAppend(tsNonNull, { ...nonNull, ts: "2027-01-01T00:02:00+00:00" }, keys, env),
    undefined,
  );
  assert.equal(
    pyAppend(pyNonNull, { ...nonNull, ts: "2027-01-01T00:02:00+00:00" }, keys, env).status,
    0,
  );
  assert.equal(readRows(tsNonNull).length, 2);
  assert.deepEqual(stripKey(readRows(tsNonNull)), stripKey(readRows(pyNonNull)));

  // Null value for missing key -> None == None -> deduplicates (stays 1 row).
  const isNull = chainEntry({ resolution_run: null });
  const tsNull = join(dir, "ts-missing-null.jsonl");
  const pyNull = join(dir, "py-missing-null.jsonl");
  writeFileSync(tsNull, seedLine);
  writeFileSync(pyNull, seedLine);
  assert.equal(
    tsAppend(tsNull, { ...isNull, ts: "2027-01-01T00:02:00+00:00" }, keys, env),
    undefined,
  );
  assert.equal(
    pyAppend(pyNull, { ...isNull, ts: "2027-01-01T00:02:00+00:00" }, keys, env).status,
    0,
  );
  assert.equal(readRows(tsNull).length, 1);
  assert.deepEqual(stripKey(readRows(tsNull)), stripKey(readRows(pyNull)));
});

void test("differential: corrupt/non-dict lines are skipped and missing outgoing key defers", (t) => {
  const { dir, env } = tempEnv(t);
  const entry = chainEntry();
  const keys = Object.keys(entry);
  const noise = ["not json{", "[1,2,3]", '"string"', "   ", ""].join("\n") + "\n";
  const seed = JSON.stringify({ ...entry, ts: "2027-01-01T00:00:00+00:00" }) + "\n";
  const tsFile = join(dir, "ts-corrupt.jsonl");
  const pyFile = join(dir, "py-corrupt.jsonl");
  writeFileSync(tsFile, noise + seed);
  writeFileSync(pyFile, noise + seed);
  assert.equal(
    tsAppend(tsFile, { ...entry, ts: "2027-01-01T00:03:00+00:00" }, keys, env),
    undefined,
  );
  assert.equal(
    pyAppend(pyFile, { ...entry, ts: "2027-01-01T00:03:00+00:00" }, keys, env).status,
    0,
  );
  assert.equal(readRows(tsFile).length, 1);
  assert.deepEqual(stripKey(readRows(tsFile)), stripKey(readRows(pyFile)));

  // Outgoing row missing a declared dedup key: Python raises KeyError, TS defers without writing.
  const missingFile = join(dir, "ts-missing-row-key.jsonl");
  assert.throws(() => tsAppend(missingFile, entry, [...keys, "absent_key"], env), Defer);
  const pyMiss = pyAppend(
    join(dir, "py-missing-row-key.jsonl"),
    entry,
    [...keys, "absent_key"],
    env,
  );
  assert.notEqual(pyMiss.status, 0);
  assert.ok(pyMiss.stderr.includes("KeyError"), pyMiss.stderr);
});

void test("differential: Python bool/int/float equality and canonical parent-symlink path", (t) => {
  const { dir, env } = tempEnv(t);
  const realDir = join(dir, "real");
  const symDir = join(dir, "sym");
  mkdirSync(realDir);
  symlinkSync(realDir, symDir);
  const entry = chainEntry({ review_run: true, resolution_run: false });
  const keys = Object.keys(entry);
  const seedRaw =
    JSON.stringify({ ...entry, ts: "2027-01-01T00:00:00+00:00" })
      .replace('"review_run":true', '"review_run":1.0')
      .replace('"resolution_run":false', '"resolution_run":0.0') + "\n";
  assert.ok(seedRaw.includes('"review_run":1.0') && seedRaw.includes('"resolution_run":0.0'));
  const tsReal = join(realDir, "ts.jsonl");
  const tsLink = join(symDir, "ts.jsonl");
  const pyReal = join(realDir, "py.jsonl");
  writeFileSync(tsReal, seedRaw);
  writeFileSync(pyReal, seedRaw);
  assert.equal(
    tsAppend(tsLink, { ...entry, ts: "2027-01-01T00:04:00+00:00" }, keys, env),
    undefined,
  );
  assert.equal(
    pyAppend(pyReal, { ...entry, ts: "2027-01-01T00:04:00+00:00" }, keys, env).status,
    0,
  );
  assert.equal(readRows(tsReal).length, 1);
  assert.deepEqual(stripKey(readRows(tsReal)), stripKey(readRows(pyReal)));
});

void test("two concurrent processes writing the same keys produce exactly one row", async (t) => {
  const { dir, env } = tempEnv(t);
  const ledger = join(dir, "concurrent.jsonl");
  const readyDir = join(dir, "ready");
  const goFile = join(dir, "go");
  mkdirSync(readyDir);
  const entry = chainEntry();
  const keys = Object.keys(entry);
  const moduleUrl = new URL("../review/review-append.ts", import.meta.url).href;
  const worker = `
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { reviewWriter } from ${JSON.stringify(moduleUrl)};
const [ledger, readyDir, goFile, id, rowJson, keysJson, version] = process.argv.slice(1);
writeFileSync(join(readyDir, id), "ready");
const waitEnd = Date.now() + 15_000;
while (!existsSync(goFile)) {
  if (Date.now() > waitEnd) process.exit(2);
}
const held = reviewWriter(ledger, { map: new Map(), text: "" }, {
  env: process.env,
  skillVersion: version,
  dedupKeys: JSON.parse(keysJson),
})(JSON.parse(rowJson), () => undefined);
if (held !== undefined) throw new Error("unexpected hold: " + held);
`;
  const children: ReturnType<typeof spawn>[] = [];
  const runChild = (id: string, ts: string) =>
    new Promise<{ code: number | null; stderr: string }>((resolveChild) => {
      const child = spawn(
        process.execPath,
        [
          "--input-type=module",
          "-e",
          worker,
          "--",
          ledger,
          readyDir,
          goFile,
          id,
          JSON.stringify({ ...entry, ts }),
          JSON.stringify(keys),
          VERSION,
        ],
        { env, stdio: ["ignore", "pipe", "pipe"] },
      );
      children.push(child);
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
      child.on("close", (code) => resolveChild({ code, stderr }));
    });
  const c1 = runChild("1", "2027-01-01T00:00:00+00:00");
  const c2 = runChild("2", "2027-01-01T00:00:01+00:00");
  const results = [c1, c2];
  const waitWithTimeout = async (
    label: string,
    ms: number,
  ): Promise<{ code: number | null; stderr: string }[]> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.all(results),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  let outcomes: { code: number | null; stderr: string }[];
  try {
    const deadline = Date.now() + 10_000;
    let bothReady = false;
    while (Date.now() < deadline) {
      const ok1 = (() => {
        try {
          readFileSync(join(readyDir, "1"));
          return true;
        } catch {
          return false;
        }
      })();
      const ok2 = (() => {
        try {
          readFileSync(join(readyDir, "2"));
          return true;
        } catch {
          return false;
        }
      })();
      if (ok1 && ok2) {
        bothReady = true;
        break;
      }
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.equal(bothReady, true, "both concurrent children must reach barrier before timeout");
    writeFileSync(goFile, "go");
    outcomes = await waitWithTimeout("concurrent children exit", 30_000);
  } finally {
    writeFileSync(goFile, "go");
    for (const child of children)
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    await waitWithTimeout("concurrent children cleanup", 5_000).catch(() => undefined);
  }
  const [r1, r2] = outcomes;
  assert.ok(r1 !== undefined && r2 !== undefined);
  assert.equal(r1.code, 0, r1.stderr);
  assert.equal(r2.code, 0, r2.stderr);
  const rawLines = readFileSync(ledger, "utf8").split("\n").filter(Boolean);
  assert.equal(
    rawLines.length,
    1,
    `expected 1 row, got ${rawLines.length}: ${rawLines.join(" | ")}`,
  );
  const onlyLine = rawLines[0];
  assert.ok(onlyLine !== undefined);
  const parsed = JSON.parse(onlyLine) as Row;
  for (const key of keys) assert.deepEqual(parsed[key], entry[key], key);
});
