import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { openStateStore } from "../state-store/entry.ts";
import { cliEntry, pipeFixture } from "./pipe-parity-fixture.fixture.ts";

function fileHashes(root: string, skipPrefix?: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const entry of readdirSync(root, { recursive: true, withFileTypes: true })) {
    if (!entry.isFile()) continue;
    const full = join(entry.parentPath, entry.name);
    const rel = full.slice(root.length + 1);
    if (
      rel.startsWith("bin/") ||
      rel === "python-spawns" ||
      rel === "worker-spawns" ||
      (skipPrefix !== undefined && rel.startsWith(skipPrefix))
    )
      continue;
    out[rel] = createHash("sha256").update(readFileSync(full)).digest("hex");
  }
  return out;
}

const LOG_STEP = {
  id: "save",
  operation: "log",
  args: {
    argv: ["--event", "friction", "--repo", "fixture", "--ref", "fixture", "--note", "audit"],
  },
};

void test("R3-F1: busy --state-db fails before any mutation and leaves HOME byte-identical", (t) => {
  const fx = pipeFixture(t, { assetsYaml: "providers: {}\n" });
  const dbDir = join(fx.home, "state");
  mkdirSync(dbDir);
  const dbPath = join(dbDir, "receipt.sqlite");
  const holder = openStateStore(dbPath);
  holder.db.exec("BEGIN IMMEDIATE");
  try {
    // Skip state/ while holder is open: closing a readFileSync fd on the DB inode drops POSIX fcntl locks.
    const before = fileHashes(fx.home, "state/");
    const res = spawnSync(
      process.execPath,
      [cliEntry, "pipe", "batch", "--state-db", dbPath, "--idempotency-key", "busy"],
      {
        cwd: fx.home,
        env: fx.env,
        input: JSON.stringify(LOG_STEP) + "\n",
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    assert.ifError(res.error);
    assert.equal(res.status, 2);
    assert.ok(res.stderr.includes("database is locked"), res.stderr);
    assert.equal(existsSync(join(fx.home, "ledger.jsonl")), false);
    assert.equal(existsSync(join(fx.home, ".idempotency")), false);
    assert.equal(fx.workerSpawns(), 0);
    assert.equal(fx.pySpawns(), "");
    assert.deepEqual(fileHashes(fx.home, "state/"), before);
  } finally {
    holder.db.exec("ROLLBACK");
    holder.close();
  }
});

void test("R3-F2: pre-exec refusal leaves existing WAL --state-db without -wal/-shm sidecars", (t) => {
  for (const key of [undefined, "batch-key"] as const) {
    const fx = pipeFixture(t, { assetsYaml: "providers: {}\n" });
    const dbDir = join(fx.home, "state");
    mkdirSync(dbDir);
    const dbPath = join(dbDir, "existing.sqlite");
    openStateStore(dbPath).close();
    assert.deepEqual(readdirSync(dbDir).sort(), ["existing.sqlite"]);
    const before = fileHashes(fx.home);
    const args = [
      cliEntry,
      "pipe",
      "batch",
      "--state-db",
      dbPath,
      ...(key === undefined ? [] : ["--idempotency-key", key]),
    ];
    const res = spawnSync(process.execPath, args, {
      cwd: fx.home,
      env: { ...fx.env, AO_ENGINE: "python" },
      input: JSON.stringify({ id: "s", operation: "severity", args: {} }) + "\n",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 1, String(key));
    assert.deepEqual(readdirSync(dbDir).sort(), ["existing.sqlite"], String(key));
    assert.deepEqual(fileHashes(fx.home), before, String(key));
    assert.equal(fx.workerSpawns(), 0, String(key));
    assert.equal(fx.pySpawns(), "", String(key));
  }

  // Also with a YAML engine: python pin and AO_ALLOW_PYTHON=0.
  const fxYaml = pipeFixture(t, {
    assetsYaml: "preferences:\n  runtime:\n    engine: python\n",
  });
  const dbDir = join(fxYaml.home, "state");
  mkdirSync(dbDir);
  const dbPath = join(dbDir, "existing.sqlite");
  openStateStore(dbPath).close();
  const res = spawnSync(
    process.execPath,
    [cliEntry, "pipe", "batch", "--state-db", dbPath, "--idempotency-key", "yaml-pin"],
    {
      cwd: fxYaml.home,
      env: { ...fxYaml.env, AO_ENGINE: undefined },
      input: JSON.stringify({ id: "s", operation: "severity", args: {} }) + "\n",
      encoding: "utf8",
      timeout: 15_000,
    },
  );
  assert.ifError(res.error);
  assert.equal(res.status, 1);
  assert.deepEqual(readdirSync(dbDir).sort(), ["existing.sqlite"]);
  assert.equal(fxYaml.workerSpawns(), 0);
  assert.equal(fxYaml.pySpawns(), "");

  // Proves refusal never opens --state-db at all (not even transiently creating -wal/-shm):
  // a read-only directory cannot create sidecar files yet pre-exec refusal still returns exit 1.
  chmodSync(dbPath, 0o444);
  chmodSync(dbDir, 0o555);
  try {
    const roRes = spawnSync(
      process.execPath,
      [cliEntry, "pipe", "batch", "--state-db", dbPath, "--idempotency-key", "ro-pin"],
      {
        cwd: fxYaml.home,
        env: { ...fxYaml.env, AO_ENGINE: undefined },
        input: JSON.stringify({ id: "s", operation: "severity", args: {} }) + "\n",
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    assert.ifError(roRes.error);
    assert.equal(roRes.status, 1, roRes.stderr);
    assert.deepEqual(readdirSync(dbDir).sort(), ["existing.sqlite"]);
  } finally {
    chmodSync(dbDir, 0o755);
    chmodSync(dbPath, 0o644);
  }
});

void test("R3-F3: state-db accepts base SQLite formats and creates absent DB on success", (t) => {
  // Schema 3 migrates to 4, DELETE converts to WAL, empty SQLite container initializes.
  for (const mode of ["schema3", "delete", "empty"] as const) {
    const fx = pipeFixture(t, { assetsYaml: "providers: {}\n" });
    const dbPath = join(fx.home, `${mode}.sqlite`);
    if (mode === "empty") {
      const db = new DatabaseSync(dbPath);
      db.exec("CREATE TABLE t(x); DROP TABLE t;");
      db.close();
    } else {
      const store = openStateStore(dbPath);
      if (mode === "schema3") {
        store.db.exec(
          "DROP TABLE pr_lineage; DROP TABLE certified_blobs; UPDATE meta SET schema_version = 3 WHERE singleton = 1;",
        );
      } else {
        store.db.exec("PRAGMA journal_mode = DELETE;");
      }
      store.close();
    }
    const res = spawnSync(
      process.execPath,
      [cliEntry, "pipe", "batch", "--state-db", dbPath, "--idempotency-key", `k-${mode}`],
      {
        cwd: fx.home,
        env: fx.env,
        input: JSON.stringify(LOG_STEP) + "\n",
        encoding: "utf8",
        timeout: 15_000,
      },
    );
    assert.ifError(res.error);
    assert.equal(res.status, 0, `${mode}: ${res.stderr}`);
    const check = new DatabaseSync(dbPath);
    try {
      const meta = check.prepare("SELECT schema_version FROM meta WHERE singleton = 1").get() as {
        schema_version: number;
      };
      const journal = check.prepare("PRAGMA journal_mode").get() as { journal_mode: string };
      assert.equal(meta.schema_version, 4, mode);
      assert.equal(journal.journal_mode.toLowerCase(), "wal", mode);
    } finally {
      check.close();
    }
    assert.equal(fx.pySpawns(), "", mode);
  }

  // Absent --state-db is created on successful unkeyed severity and explicit-key log (matching base).
  for (const [label, step] of [
    ["unkeyed-severity", { id: "s", operation: "severity", args: {} }],
    [
      "explicit-key-log",
      {
        id: "s",
        operation: "log",
        args: {
          argv: [
            "--event",
            "friction",
            "--repo",
            "fixture",
            "--ref",
            "fixture",
            "--note",
            "audit",
            "--idempotency-key",
            "explicit",
          ],
        },
      },
    ],
  ] as const) {
    const fx = pipeFixture(t, { assetsYaml: "providers: {}\n" });
    const dbPath = join(fx.home, "fresh.sqlite");
    const res = spawnSync(process.execPath, [cliEntry, "pipe", "batch", "--state-db", dbPath], {
      cwd: fx.home,
      env: fx.env,
      input: JSON.stringify(step) + "\n",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, `${label}: ${res.stderr}`);
    assert.equal(existsSync(dbPath), true, label);
    assert.equal(fx.pySpawns(), "", label);
  }
});

void test("R3-F4: preferences.runtime.engine: hybrid in assets runs TS with AO_ALLOW_PYTHON=0", (t) => {
  const fx = pipeFixture(t, {
    assetsYaml: "preferences:\n  runtime:\n    engine: hybrid\n",
  });
  const baseEnv = { ...fx.env, AO_ENGINE: undefined };

  // Ported step succeeds in TS with guard on and unset.
  for (const allow of ["0", undefined] as const) {
    fx.resetTraces();
    const res = spawnSync(process.execPath, [cliEntry, "pipe", "batch"], {
      cwd: fx.home,
      env: { ...baseEnv, AO_ALLOW_PYTHON: allow },
      input: JSON.stringify({ id: "s", operation: "severity", args: {} }) + "\n",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(res.error);
    assert.equal(res.status, 0, `${String(allow)}: ${res.stderr}`);
    assert.ok(res.stdout.includes("P0:"), res.stdout);
    assert.equal(fx.workerSpawns(), 1, String(allow));
    assert.equal(fx.pySpawns(), "", String(allow));
  }

  // Deferring step blocks under AO_ALLOW_PYTHON=0 and falls back when unset.
  fx.resetTraces();
  const deferredBlocked = spawnSync(process.execPath, [cliEntry, "pipe", "batch"], {
    cwd: fx.home,
    env: baseEnv,
    input: JSON.stringify({ id: "h", operation: "history", args: { json: true } }) + "\n",
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(deferredBlocked.error);
  assert.equal(deferredBlocked.status, 1);
  assert.ok(deferredBlocked.stdout.includes("step deferred to Python"), deferredBlocked.stdout);
  assert.equal(fx.workerSpawns(), 1);
  assert.equal(fx.pySpawns(), "");

  // Per-step --assets with engine: hybrid is accepted; engine: python is refused.
  const hybridStepAssets = join(fx.home, "step-hybrid.yaml");
  const pythonStepAssets = join(fx.home, "step-python.yaml");
  writeFileSync(hybridStepAssets, "preferences:\n  runtime:\n    engine: hybrid\n");
  writeFileSync(pythonStepAssets, "preferences:\n  runtime:\n    engine: python\n");
  fx.resetTraces();
  const stepHybrid = spawnSync(process.execPath, [cliEntry, "pipe", "batch"], {
    cwd: fx.home,
    env: baseEnv,
    input:
      JSON.stringify({ id: "s", operation: "severity", args: { assets: hybridStepAssets } }) + "\n",
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(stepHybrid.error);
  assert.equal(stepHybrid.status, 0);
  assert.equal(fx.pySpawns(), "");

  fx.resetTraces();
  const stepPython = spawnSync(process.execPath, [cliEntry, "pipe", "batch"], {
    cwd: fx.home,
    env: baseEnv,
    input:
      JSON.stringify({ id: "s", operation: "severity", args: { assets: pythonStepAssets } }) + "\n",
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(stepPython.error);
  assert.equal(stepPython.status, 1);
  assert.equal(fx.workerSpawns(), 0);
  assert.equal(fx.pySpawns(), "");

  // Counterexamples: default assets engine: python and per-command python slice_override still block.
  for (const yaml of [
    "preferences:\n  runtime:\n    engine: python\n",
    "preferences:\n  runtime:\n    engine: hybrid\n    slice_overrides:\n      severity: python\n",
  ]) {
    const fxPin = pipeFixture(t, { assetsYaml: yaml });
    const pinRes = spawnSync(process.execPath, [cliEntry, "pipe", "batch"], {
      cwd: fxPin.home,
      env: { ...fxPin.env, AO_ENGINE: "hybrid" },
      input: JSON.stringify({ id: "s", operation: "severity", args: {} }) + "\n",
      encoding: "utf8",
      timeout: 15_000,
    });
    assert.ifError(pinRes.error);
    assert.equal(pinRes.status, 1, yaml);
    assert.equal(fxPin.workerSpawns(), 0, yaml);
    assert.equal(fxPin.pySpawns(), "", yaml);
  }
});

void test("R3-F5: non-pipe --rpc-worker preserves base lock behavior while --pipe stays effect-free", (t) => {
  const payload =
    "null\t" +
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "mutate",
      params: {
        command: "item",
        argv: ["missing", "item-7", "--state", "in progress", "--idempotency-key", "mode-key"],
      },
    }) +
    "\n";

  // Plain --rpc-worker (no --pipe) when Python fallback is allowed: preserves base lock creation before defer.
  const fxRpc = pipeFixture(t, { assetsYaml: "providers: {}\n" });
  const rpcRes = spawnSync(process.execPath, [cliEntry, "--rpc-worker"], {
    cwd: fxRpc.home,
    env: { ...fxRpc.env, AO_ALLOW_PYTHON: undefined },
    input: payload,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(rpcRes.error);
  assert.equal(rpcRes.status, 0);
  assert.equal(rpcRes.stdout, '{"status":"defer"}\n');
  const idempDir = join(fxRpc.home, ".idempotency");
  assert.equal(existsSync(idempDir), true);
  assert.ok(
    readdirSync(idempDir).some((name) => name.startsWith("lock-")),
    String(readdirSync(idempDir)),
  );

  // Plain --rpc-worker with AO_ALLOW_PYTHON=0: refuses before effects with zero .idempotency/ side effects.
  const fxBlocked = pipeFixture(t, { assetsYaml: "providers: {}\n" });
  const blockedRes = spawnSync(process.execPath, [cliEntry, "--rpc-worker"], {
    cwd: fxBlocked.home,
    env: fxBlocked.env,
    input: payload,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(blockedRes.error);
  assert.equal(blockedRes.status, 0);
  const blockedReply = JSON.parse(blockedRes.stdout) as {
    id: number;
    error: { code: number; message: string };
  };
  assert.equal(blockedReply.id, 1);
  assert.equal(blockedReply.error.code, -32000);
  assert.ok(blockedReply.error.message.includes("error:"));
  assert.ok(blockedReply.error.message.includes("action:"));
  assert.equal(existsSync(join(fxBlocked.home, ".idempotency")), false);

  // Pipe --rpc-worker --pipe with AO_ALLOW_PYTHON=0: refuses read-only with zero .idempotency/ side effects.
  const fxPipe = pipeFixture(t, { assetsYaml: "providers: {}\n" });
  const pipeRes = spawnSync(process.execPath, [cliEntry, "--rpc-worker", "--pipe"], {
    cwd: fxPipe.home,
    env: fxPipe.env,
    input: payload,
    encoding: "utf8",
    timeout: 15_000,
  });
  assert.ifError(pipeRes.error);
  assert.equal(pipeRes.status, 0);
  const pipeReply = JSON.parse(pipeRes.stdout) as {
    id: number;
    result: { status: number; stdout: string; stderr: string };
  };
  assert.equal(pipeReply.id, 1);
  assert.equal(pipeReply.result.status, 1);
  assert.ok(pipeReply.result.stderr.includes("error:"));
  assert.ok(pipeReply.result.stderr.includes("action:"));
  assert.equal(existsSync(join(fxPipe.home, ".idempotency")), false);
});
