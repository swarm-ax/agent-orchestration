import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../tooling/process-timeout.fixture.ts";

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const cli = new URL("../cli.ts", import.meta.url);
const engineDir = new URL("../../", import.meta.url);

const tk = (thread: string): string => createHash("sha256").update(thread).digest("hex");
const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";
const usageRow = (extra: Record<string, unknown> = {}): string =>
  line({
    event: "usage",
    ts: "2026-12-01T00:00:01Z",
    ref: "PR-1",
    role: "implementer",
    tier_thread: "t-1",
    service_tier: "ultrafast",
    usage: { input_tokens: { value: 10, provenance: "observed" } },
    ...extra,
  });
const frictionRow = (thread = "t-1"): string =>
  line({
    event: "friction",
    ts: "2026-12-01T00:00:02Z",
    failure_class: "unapproved-fast-tier",
    thread_key: tk(thread),
  });

const BASE_ASSETS = "providers: []\npreferences:\n  usage: {flag_unapproved_fast: true}\n";
const LOCK_NAME = "ledger.jsonl.write.lock.sqlite";

function createHealthyLock(path: string, version = 1): void {
  const db = new DatabaseSync(path);
  db.exec(
    `CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO guard VALUES(1); PRAGMA user_version=${version};`,
  );
  db.close();
  chmodSync(path, 0o600);
}

type TreeEntry = { kind: string; mode: number; content: string };

function snapshotDir(dir: string): Record<string, TreeEntry> {
  if (lstatSync(dir, { throwIfNoEntry: false }) === undefined) return {};
  const out: Record<string, TreeEntry> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink())
      out[name] = { kind: "symlink", mode: st.mode & 0o777, content: readlinkSync(full) };
    else if (st.isDirectory()) out[name] = { kind: "dir", mode: st.mode & 0o777, content: "" };
    else
      out[name] = {
        kind: "file",
        mode: st.mode & 0o777,
        content: readFileSync(full).toString("hex"),
      };
  }
  return out;
}

function restoreWritable(dir: string): void {
  try {
    chmodSync(dir, 0o700);
  } catch {
    return;
  }
  let names: string[] = [];
  try {
    names = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of names) {
    const full = join(dir, name);
    const st = lstatSync(full, { throwIfNoEntry: false });
    if (st === undefined || st.isSymbolicLink()) continue;
    try {
      chmodSync(full, st.isDirectory() ? 0o700 : 0o600);
    } catch {
      // ignore cleanup error
    }
  }
}

type Box = {
  root: string;
  cfg: string;
  cwd: string;
  state: string;
  assets: string;
  ledger: string;
};

type BoxOpts = {
  hostId?: "valid" | "missing" | "empty" | "invalid-utf8" | "directory";
  setupLock?: (cfg: string, ledger: string) => void;
};

function makeBox(records: Record<string, string>, opts: BoxOpts = {}): Box {
  const root = mkdtempSync(join(tmpdir(), "history-fast-tiers-r2-"));
  chmodSync(root, 0o700);
  const cfg = join(root, "cfg");
  const cwd = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(cfg, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  const ao = join(state, "agent-orchestration");
  const mode = opts.hostId ?? "valid";
  if (mode !== "missing") {
    mkdirSync(ao, { mode: 0o700 });
    const hostFile = join(ao, "host-id");
    if (mode === "valid") {
      writeFileSync(hostFile, "host-test-0001\n");
      chmodSync(hostFile, 0o600);
    } else if (mode === "empty") {
      writeFileSync(hostFile, "");
      chmodSync(hostFile, 0o600);
    } else if (mode === "invalid-utf8") {
      writeFileSync(hostFile, Buffer.from([0xff, 0xfe, 0xfd]));
      chmodSync(hostFile, 0o600);
    } else {
      mkdirSync(hostFile, { mode: 0o700 });
    }
  }
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(assets, BASE_ASSETS);
  for (const [name, data] of Object.entries(records)) writeFileSync(join(cfg, name), data);
  opts.setupLock?.(cfg, ledger);
  return { root, cfg, cwd, state, assets, ledger };
}

function dropBox(box: Box): void {
  restoreWritable(box.cfg);
  restoreWritable(box.state);
  rmSync(box.root, { recursive: true, force: true });
}

function invoke(
  box: Box,
  args: string[],
  mode: "py" | "native" | "hybrid",
  timeout = PROCESS_HANG_TIMEOUT_MS,
) {
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: box.root,
    XDG_STATE_HOME: box.state,
    AGENT_ORCHESTRATION_ASSETS: box.assets,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_NO_DAEMON: "1",
  };
  if (mode === "py") env._AO_HANDED_OFF = "1";
  else {
    env.AO_ENGINE = "ts";
    env.AO_ENGINE_DIR = engineDir.pathname;
    if (mode === "native") env.AO_ALLOW_PYTHON = "0";
  }
  const res = spawnSync(
    mode === "py" ? "python3" : process.execPath,
    mode === "py" ? [orch.pathname, "history", ...args] : [cli.pathname, "history", ...args],
    { cwd: box.cwd, env, encoding: "utf8", timeout },
  );
  assert.ifError(res.error);
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

function checkLockSchema(path: string): number {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const version = db.prepare("PRAGMA user_version").get()?.user_version;
    const rows = db.prepare("SELECT id FROM guard").all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0]?.id, 1);
    return Number(version);
  } finally {
    db.close();
  }
}

function lockShape(dir: string): Record<string, TreeEntry> {
  const snap = snapshotDir(dir);
  const lock = snap[LOCK_NAME];
  if (lock !== undefined && lock.kind === "file" && lock.content !== "") {
    snap[LOCK_NAME] = {
      kind: lock.kind,
      mode: lock.mode,
      content: `sqlite:v${checkLockSchema(join(dir, LOCK_NAME))}`,
    };
  }
  return snap;
}

const r3Records = { "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow() };

// F2: formatting/metric defers must happen BEFORE tryLockDb creates a lock file.
void test("F2: history defers non-ASCII effective model without creating lock", () => {
  const box = makeBox({
    "ledger.jsonl":
      line({
        event: "select",
        ts: "2026-12-01T00:00:00Z",
        ref: "PR-1",
        role: "orchestrator",
        provider: "claude",
        model: "opus",
        effort: "high",
        effective: "claude:módel@high",
      }) +
      usageRow({ provider: "codex" }) +
      frictionRow(),
  });
  try {
    const beforeCfg = snapshotDir(box.cfg);
    const beforeState = snapshotDir(join(box.state, "agent-orchestration"));
    const na = invoke(box, [], "native");
    assert.equal(na.code, 1, `expected defer, got stdout=${na.stdout}`);
    assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    assert.deepEqual(snapshotDir(box.cfg), beforeCfg);
    assert.deepEqual(snapshotDir(join(box.state, "agent-orchestration")), beforeState);
  } finally {
    dropBox(box);
  }
});

void test("F2: history --usage defers unsafe integer metric without creating lock", () => {
  const box = makeBox({
    "ledger.jsonl":
      usageRow({ provider: "codex", usage: { usd: { value: 2 ** 53 } } }) + frictionRow(),
  });
  try {
    const beforeCfg = snapshotDir(box.cfg);
    const beforeState = snapshotDir(join(box.state, "agent-orchestration"));
    const na = invoke(box, ["--usage"], "native");
    assert.equal(na.code, 1, `expected defer, got stdout=${na.stdout}`);
    assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    assert.deepEqual(snapshotDir(box.cfg), beforeCfg);
    assert.deepEqual(snapshotDir(join(box.state, "agent-orchestration")), beforeState);
  } finally {
    dropBox(box);
  }
});

// Missing and damaged host-id cases must defer cleanly without creating lock files.
for (const hostId of ["missing", "empty", "invalid-utf8", "directory"] as const) {
  void test(`host-id ${hostId}: defers natively leaving cfg and state untouched`, () => {
    const box = makeBox(r3Records, { hostId });
    try {
      const beforeCfg = snapshotDir(box.cfg);
      const beforeState = snapshotDir(join(box.state, "agent-orchestration"));
      const na = invoke(box, [], "native");
      assert.equal(na.code, 1, `expected defer for host-id=${hostId}, got stdout=${na.stdout}`);
      assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
      assert.deepEqual(snapshotDir(box.cfg), beforeCfg);
      assert.deepEqual(snapshotDir(join(box.state, "agent-orchestration")), beforeState);
    } finally {
      dropBox(box);
    }
  });
}

// All 9 R3 write-lock cases (8 twin-copy + 1 busy lock).
const r3TwinCases: [string, (cfg: string, ledger: string) => void][] = [
  ["lock absent", () => {}],
  ["lock healthy", (_cfg, ledger) => createHealthyLock(ledger + ".write.lock.sqlite")],
  ["0555 parent dir (lock absent)", (cfg) => chmodSync(cfg, 0o555)],
  [
    "directory at lock path",
    (_cfg, ledger) => mkdirSync(ledger + ".write.lock.sqlite", { mode: 0o700 }),
  ],
  [
    "dangling symlink",
    (_cfg, ledger) => symlinkSync("missing.sqlite", ledger + ".write.lock.sqlite"),
  ],
  [
    "corrupt SQLite file",
    (_cfg, ledger) => {
      const p = ledger + ".write.lock.sqlite";
      writeFileSync(p, "not a sqlite database at all");
      chmodSync(p, 0o600);
    },
  ],
  [
    "0644 permissions",
    (_cfg, ledger) => {
      const p = ledger + ".write.lock.sqlite";
      createHealthyLock(p);
      chmodSync(p, 0o644);
    },
  ],
  ["user_version=99", (_cfg, ledger) => createHealthyLock(ledger + ".write.lock.sqlite", 99)],
];

for (const [name, setupLock] of r3TwinCases) {
  void test(`history R3 twin-copy: ${name}`, () => {
    const pyBox = makeBox(r3Records, { setupLock });
    const hyBox = makeBox(r3Records, { setupLock });
    const naBox = makeBox(r3Records, { setupLock });
    try {
      const py = invoke(pyBox, [], "py");
      const hy = invoke(hyBox, [], "hybrid");
      assert.deepEqual([hy.code, hy.stdout, hy.stderr], [py.code, py.stdout, py.stderr]);
      if (name.includes("0555")) {
        restoreWritable(pyBox.cfg);
        restoreWritable(hyBox.cfg);
        restoreWritable(naBox.cfg);
      }
      if (name === "lock absent" || name === "lock healthy") {
        const na = invoke(naBox, [], "native");
        assert.deepEqual([na.code, na.stdout, na.stderr], [py.code, py.stdout, py.stderr]);
        assert.deepEqual(
          name === "lock absent" ? lockShape(naBox.cfg) : snapshotDir(naBox.cfg),
          name === "lock absent" ? lockShape(pyBox.cfg) : snapshotDir(pyBox.cfg),
        );
        assert.deepEqual(
          snapshotDir(join(naBox.state, "agent-orchestration")),
          snapshotDir(join(pyBox.state, "agent-orchestration")),
        );
      } else {
        if (name.includes("0555")) chmodSync(naBox.cfg, 0o555);
        const beforePath = join(naBox.cfg, LOCK_NAME);
        const beforeStat = lstatSync(beforePath, { bigint: true, throwIfNoEntry: false });
        const beforeBytes =
          beforeStat !== undefined && beforeStat.isFile() ? readFileSync(beforePath) : undefined;
        const na = invoke(naBox, [], "native");
        assert.equal(na.code, 1, `expected native defer on ${name}`);
        assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
        const afterStat = lstatSync(beforePath, { bigint: true, throwIfNoEntry: false });
        if (beforeBytes !== undefined) {
          assert.ok(afterStat !== undefined && afterStat.isFile());
          assert.deepEqual(readFileSync(beforePath), beforeBytes);
          assert.equal(afterStat.mtimeNs, beforeStat?.mtimeNs);
          assert.equal(afterStat.ino, beforeStat?.ino);
          assert.equal(afterStat.mode & 0o777n, (beforeStat?.mode ?? 0n) & 0o777n);
        }
      }
      assert.deepEqual(
        name === "lock absent" ? lockShape(hyBox.cfg) : snapshotDir(hyBox.cfg),
        name === "lock absent" ? lockShape(pyBox.cfg) : snapshotDir(pyBox.cfg),
      );
      assert.deepEqual(
        snapshotDir(join(hyBox.state, "agent-orchestration")),
        snapshotDir(join(pyBox.state, "agent-orchestration")),
      );
    } finally {
      dropBox(pyBox);
      dropBox(hyBox);
      dropBox(naBox);
    }
  });
}

void test("history R3: lock busy defers immediately without modifying lock", () => {
  const box = makeBox(r3Records, {
    setupLock: (_cfg, ledger) => createHealthyLock(ledger + ".write.lock.sqlite"),
  });
  const lockPath = join(box.cfg, LOCK_NAME);
  const before = readFileSync(lockPath);
  const holder = new DatabaseSync(lockPath);
  try {
    holder.exec("BEGIN IMMEDIATE");
    const na = invoke(box, [], "native", 10_000); // timeout-contract: defer before the 30 s write lock wait
    assert.equal(na.code, 1, `expected native defer on busy lock, got stdout=${na.stdout}`);
    assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    assert.deepEqual(readFileSync(lockPath), before);
  } finally {
    try {
      holder.exec("ROLLBACK");
    } catch {
      // ignore
    }
    holder.close();
    dropBox(box);
  }
});

// R1 review F2: unrelated quirk key (1pool) must not force deferral on a standard codex run.
for (const args of [[], ["--usage"]] as string[][]) {
  const label = args.length === 0 ? "history" : "history --usage";

  void test(`R1-F2: ${label} ignores unrelated quirk key 1pool on standard codex run`, () => {
    const records = {
      "catalog.local.yaml": "quirks:\n  1pool: {fast_quota_multiplier: 2}\n",
      "ledger.jsonl": usageRow({ provider: "codex", service_tier: "standard" }),
    };
    const pyBox = makeBox(records);
    const naBox = makeBox(records);
    try {
      const py = invoke(pyBox, args, "py");
      const na = invoke(naBox, args, "native");
      assert.deepEqual([na.code, na.stdout, na.stderr], [py.code, py.stdout, py.stderr]);
      assert.equal(na.code, 0);
      assert.equal(na.stdout.includes("note:"), false);
      assert.equal(readdirSync(naBox.cfg).includes(LOCK_NAME), false);
    } finally {
      dropBox(pyBox);
      dropBox(naBox);
    }
  });

  // R1 review F3: T3 row with model: 0.0 is falsy in Python and falls back to requested_model family.
  void test(`R1-F3: ${label} treats model 0.0 as falsy and uses requested_model family`, () => {
    const records = {
      "catalog.local.yaml":
        "quirks:\n  anthropic: {standard_service_tiers: [default, standard, auto, calm]}\n",
      "ledger.jsonl":
        usageRow({
          source: "t3",
          provider: "pool-x",
          model: 0.0,
          requested_model: "claude-opus-5-6",
          service_tier: "calm",
        }) + frictionRow(),
    };
    // JSON.stringify(0.0) writes "0", so emit literal "0.0" to exercise float decoding.
    records["ledger.jsonl"] = records["ledger.jsonl"].replace('"model":0,', '"model":0.0,');
    const pyBox = makeBox(records);
    const naBox = makeBox(records);
    try {
      const py = invoke(pyBox, args, "py");
      const na = invoke(naBox, args, "native");
      assert.deepEqual([na.code, na.stdout, na.stderr], [py.code, py.stdout, py.stderr]);
      assert.equal(na.code, 0);
      assert.equal(na.stdout.includes("note:"), false);
      assert.equal(readdirSync(naBox.cfg).includes(LOCK_NAME), false);
    } finally {
      dropBox(pyBox);
      dropBox(naBox);
    }
  });
}
