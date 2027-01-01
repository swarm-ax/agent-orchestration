import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import * as fs from "node:fs";
import { join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { holdLockDb } from "../shared/lock-db.ts";
import { guarded } from "../shared/result.ts";
import { preflightQuotaHistory } from "./probe-quota-history.ts";

// Route                         Answer                         Defer unchanged          Never
// single / fallback / numbered  active tail + locked rotation   odd archive, bad clock   scan archives for prior
// disabled rotation / empty     append / no-op                 unsafe path or identity  create on admission
// split / order / usage         migration guidance              before sampling          open a writer
// other writer / replacement    recompute from active file     unsafe lock              rotate on stale size
// interrupted append            advisory, repair next call     only before effects      replay a batch
const ORCH = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts/orch.py");
const LEDGER_LOCK = ".write.lock.sqlite";
const iso = "2026-12-25T12:00:00+00:00";
const resets_at = "2026-12-25T15:00:00+00:00";
const row = { provider: "codex", window: "5h", used_percent: 25, resets_at };
const prior = JSON.stringify({ event: "quota-sample", ts: iso, ...row }) + "\n";
const archive = ".archive-0000000000000001";

function fixture(t: TestContext, prefs = "") {
  const cwd = fs.mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "probe-history-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const ledger = join(cwd, "ledger.jsonl");
  const env = {
    HOME: cwd,
    TMPDIR: cwd,
    PATH: "/usr/bin:/bin",
    AO_HOST_ID: "fixture",
    AO_NATIVE: "0",
    AO_ENGINE: "python",
    TZ: "UTC",
  };
  const assetsText = "preferences: {ledger: {" + prefs + "}}\nproviders:\n  - id: codex\n";
  return { cwd, ledger, env, assetsText, iso, min: 15 };
}

void test("preflight and empty batches leave no state; refused layouts give migration guidance", (t) => {
  const f = fixture(t);
  const input = { ...f, ledger: "missing/ledger", env: { HOME: f.cwd, PATH: "." } };
  preflightQuotaHistory(input)([]);
  assert.throws(() => preflightQuotaHistory({ ...input, env: {} }), pythonRegex("host id"));
  const refused = (target: Parameters<typeof preflightQuotaHistory>[0]) => {
    const result = guarded(() => {
      preflightQuotaHistory(target);
      assert.fail("expected migration refusal");
    });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 1);
    assert.ok(result.stdout.includes(".order") && result.stdout.includes(".usage.jsonl"));
  };
  refused({ ...input, assetsText: "preferences: {ledger: {layout: split}}" });
  assert.deepEqual(fs.readdirSync(f.cwd), []);
  for (const suffix of [".order", ".usage.jsonl", LEDGER_LOCK + "-wal", ".archive-bad"]) {
    const path = f.ledger + suffix;
    fs.writeFileSync(path, "", { mode: 0o644 });
    if (suffix === ".order" || suffix === ".usage.jsonl") refused(f);
    else assert.throws(() => preflightQuotaHistory(f), pythonRegex("ledger|archive"));
    assert.deepEqual(fs.readdirSync(f.cwd), ["ledger.jsonl" + suffix]);
    fs.unlinkSync(path);
  }
});

void test("an unrelated .split file leaves quota history admissible", (t) => {
  const f = fixture(t);
  const sidecar = f.ledger + ".split";
  fs.writeFileSync(f.ledger, prior);
  fs.writeFileSync(sidecar, "unrelated\n");
  preflightQuotaHistory({ ...f, splitPolicy: "defer" })([]);
  assert.equal(fs.readFileSync(f.ledger, "utf8"), prior);
  assert.equal(fs.readFileSync(sidecar, "utf8"), "unrelated\n");
  assert.deepEqual(fs.readdirSync(f.cwd), ["ledger.jsonl", "ledger.jsonl.split"]);
});

void test("admission tolerates a busy writer without rotating or appending", (t) => {
  const f = fixture(t, "rotate_bytes: 1");
  fs.writeFileSync(f.ledger, prior);
  holdLockDb(f.ledger + LEDGER_LOCK).release();
  const held = holdLockDb(f.ledger + LEDGER_LOCK);
  try {
    preflightQuotaHistory(f);
  } finally {
    held.release();
  }
  assert.equal(fs.readFileSync(f.ledger, "utf8"), prior);
  assert.ok(!fs.existsSync(f.ledger + archive));
});

void test("relative caller PATH and state give a stable host id, read again at publication", (t) => {
  const f = fixture(t);
  const input = { ...f, env: { HOME: f.cwd, PATH: "bin:.", XDG_STATE_HOME: "state" } };
  const host = join(f.cwd, "state/agent-orchestration/host-id");
  const write = preflightQuotaHistory(input);
  assert.deepEqual(fs.readdirSync(f.cwd), []);
  write([row]);
  const id = fs.readFileSync(host, "utf8").trim();
  assert.ok(id.length === 32 && fs.readFileSync(f.ledger, "utf8").includes(id));
  assert.throws(() => write([row]), pythonRegex("already"));
  const next = preflightQuotaHistory(input);
  fs.writeFileSync(host, "winner\n");
  next([{ ...row, used_percent: 40 }]);
  assert.ok(fs.readFileSync(f.ledger, "utf8").includes('"host_id":"winner"'));
});

const exec = Object.getOwnPropertyDescriptor(DatabaseSync.prototype, "exec")
  ?.value as DatabaseSync["exec"];
void test("replacement at BEGIN changes the throttle before any rotation", (t) => {
  const f = fixture(t, "rotate_bytes: 1");
  fs.writeFileSync(f.ledger, "broken");
  const write = preflightQuotaHistory(f);
  let changed = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (sql === "BEGIN IMMEDIATE" && !changed) {
      changed = true;
      fs.writeFileSync(f.ledger + ".next", prior);
      fs.renameSync(f.ledger + ".next", f.ledger);
    }
    exec.call(this, sql);
  });
  write([row]);
  assert.ok(changed);
  assert.equal(fs.readFileSync(f.ledger, "utf8"), prior);
  assert.ok(!fs.existsSync(f.ledger + archive));
});

function seed(f: ReturnType<typeof fixture>) {
  const file = join(f.cwd, "assets.yaml");
  fs.writeFileSync(file, f.assetsText);
  const sessions = join(f.cwd, ".codex/sessions/2026/12/25");
  fs.mkdirSync(sessions, { recursive: true });
  const primary = { used_percent: 25, window_minutes: 300, resets_at };
  fs.writeFileSync(
    join(sessions, "rollout-one.jsonl"),
    JSON.stringify({ timestamp: iso, payload: { type: "token_count", rate_limits: { primary } } }) +
      "\n",
  );
  const args = ["--assets", file, "--now", iso, "--provider", "codex"];
  return args;
}

function oracle(f: ReturnType<typeof fixture>) {
  const args = seed(f);
  const out = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args], {
    env: f.env,
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(out.error);
  assert.equal(out.status, 0, out.stdout + out.stderr);
  return { status: "handled", exitCode: out.status, stdout: out.stdout, stderr: out.stderr };
}

function history(cwd: string) {
  return fs
    .readdirSync(cwd)
    .filter((name) => name.startsWith("ledger"))
    .sort()
    .map((name) => [
      name,
      name.endsWith(".sqlite")
        ? "lock"
        : fs
            .readFileSync(join(cwd, name), "utf8")
            .replaceAll(pythonRegex('"idempotency_key":"[0-9a-f]{32}"', "g"), "ID"),
    ]);
}

void test("quota batches match the CLI after a second writer, replacement and interrupted tail", async (t) => {
  const { runLiveProbeCommand } = await import("./entry-probe-live.ts");
  for (const prefs of ["", "layout: daily, rotate_bytes: 1", "layout: single, rotate_bytes: 0"]) {
    const py = fixture(t, prefs);
    const ts = fixture(t, prefs);
    for (const event of ["append", "second", "replace", "interrupted"]) {
      const write = preflightQuotaHistory(ts);
      for (const f of [ts, py]) {
        if (event === "replace") {
          fs.renameSync(f.ledger, f.ledger + archive);
          fs.writeFileSync(f.ledger, "{}\n");
        }
        if (event === "interrupted") fs.appendFileSync(f.ledger, '{"event":');
      }
      const expected = oracle(py);
      if (!prefs) {
        const file = join(ts.cwd, "assets.yaml");
        fs.writeFileSync(file, ts.assetsText);
        const result = runLiveProbeCommand(
          ["--assets", file, "--now", iso, "--provider", "codex"],
          {
            env: ts.env,
            samplers: { codex: () => ({ ok: true, result: row }) },
            onQuotaSamples: (_ledger, samples) => write(samples),
          },
        );
        assert.deepEqual(result, expected);
      } else write([row]);
      assert.deepEqual(history(ts.cwd), history(py.cwd), prefs + " " + event);
    }
  }
});

void test("a partial append keeps the assets decision and no engine replays it", (t) => {
  const run = (python: boolean) => {
    const f = fixture(t);
    const args = seed(f);
    const initial = "x".repeat(65536 - 50) + "\n";
    fs.writeFileSync(f.ledger, initial);
    const cmd = python
      ? ["python3", "-I", "-B", ORCH]
      : [process.execPath, resolve(import.meta.dirname, "../../cli.ts")];
    const result = spawnSync(
      "/bin/sh",
      ["-c", 'trap "" XFSZ; ulimit -f 128; exec "$@"', "sh", ...cmd, "probe", ...args],
      {
        env: { ...f.env, AO_ENGINE: python ? "python" : "ts", AO_ALLOW_PYTHON: python ? "1" : "0" },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stdout + result.stderr + String(result.signal));
    assert.ok(result.stdout.includes("quota history could not be saved"), result.stdout);
    assert.equal(fs.statSync(f.ledger).size, 65536);
    return {
      code: result.status,
      stdout: result.stdout,
      stderr: result.stderr,
      assets: fs.readFileSync(join(f.cwd, "assets.yaml"), "utf8"),
      bytes: fs.readFileSync(f.ledger, "utf8").slice(initial.length),
    };
  };
  assert.deepEqual(run(false), run(true));
});

void test("another writer replaces the ledger while Python and TS enter the lock", async (t) => {
  const py = fixture(t, "rotate_bytes: 1");
  const ts = fixture(t, "rotate_bytes: 1");
  for (const f of [ts, py]) {
    fs.writeFileSync(f.ledger, "broken");
    holdLockDb(f.ledger + LEDGER_LOCK).release();
  }
  const replace = (path: string) => {
    fs.writeFileSync(path + ".next", prior);
    fs.renameSync(path + ".next", path);
  };
  const write = preflightQuotaHistory(ts);
  const traceable = spawnSync("/usr/bin/strace", ["-e", "trace=fcntl", "/bin/true"]).status === 0;
  if (!traceable) {
    replace(py.ledger);
    oracle(py);
    t.diagnostic("Without ptrace, the oracle sees the replacement before the call.");
  } else {
    const held = holdLockDb(py.ledger + LEDGER_LOCK);
    const child = spawn(
      "/usr/bin/strace",
      ["-yy", "-e", "trace=fcntl", "python3", "-I", "-B", ORCH, "probe", ...seed(py)],
      { env: py.env, timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    let trace = "";
    let output = "";
    let replaced = false;
    child.stdout.setEncoding("utf8").on("data", (data: string) => {
      output += data;
    });
    child.stderr.setEncoding("utf8").on("data", (data: string) => {
      trace += data;
      if (
        !replaced &&
        trace
          .split("\n")
          .some((line) => line.includes(py.ledger + LEDGER_LOCK) && line.includes("EAGAIN"))
      ) {
        replace(py.ledger);
        replaced = true;
        held.release();
      }
    });
    try {
      const status = await new Promise<number | null>((accept, reject) => {
        child.on("error", reject);
        child.on("close", accept);
      });
      assert.equal(status, 0, output + trace.slice(-500));
      assert.ok(replaced);
    } finally {
      held.release();
    }
  }
  let entered = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    if (!entered && sql === "BEGIN IMMEDIATE") {
      entered = true;
      replace(ts.ledger);
    }
    exec.call(this, sql);
  });
  write([row]);
  assert.ok(entered);
  assert.deepEqual(history(ts.cwd), history(py.cwd));
  assert.equal(fs.readFileSync(ts.ledger, "utf8"), prior);
});

void test("a failed publication consumes its writer and a changed layout gives an exact retry", async (t) => {
  const { runLiveProbeCommand } = await import("./entry-probe-live.ts");
  const f = fixture(t);
  const write = preflightQuotaHistory(f);
  fs.writeFileSync(f.ledger + LEDGER_LOCK, "bad", { mode: 0o600 });
  assert.throws(() => write([row]), pythonRegex("could not be saved"));
  fs.unlinkSync(f.ledger + LEDGER_LOCK);
  assert.throws(() => write([row]), pythonRegex("already"));
  assert.deepEqual(fs.readdirSync(f.cwd), []);
  const publish = preflightQuotaHistory(f);
  const file = join(f.cwd, "assets.yaml");
  fs.writeFileSync(file, f.assetsText);
  const args = ["--assets", file, "--now", iso, "--provider", "codex"];
  let calls = 0;
  const result = runLiveProbeCommand(args, {
    env: f.env,
    samplers: {
      codex: () => {
        calls++;
        return { ok: true, result: row };
      },
    },
    onQuotaSamples: (_path, samples) => {
      fs.writeFileSync(f.ledger + ".order", "S");
      publish(samples);
    },
  });
  assert.equal(calls, 1);
  assert.deepEqual(result, {
    status: "handled",
    exitCode: 1,
    stderr: "",
    stdout:
      "action: assets saved but quota history changed; rerun orch.py probe " +
      args.join(" ") +
      "\n",
  });
  assert.ok(!fs.existsSync(f.ledger));
  assert.ok(!fs.existsSync(f.ledger + LEDGER_LOCK));
});

void test("zero disables rotation even over the default size, and a batch rotates between rows", (t) => {
  const disabled = fixture(t, "rotate_bytes: 0");
  fs.writeFileSync(disabled.ledger, "x".repeat(2 * 1024 * 1024));
  preflightQuotaHistory(disabled)([row]);
  assert.ok(!fs.existsSync(disabled.ledger + archive));
  const f = fixture(t, "rotate_bytes: 1");
  preflightQuotaHistory(f)([row, { ...row, used_percent: 50 }]);
  assert.ok(fs.readFileSync(f.ledger + archive, "utf8").includes('"used_percent":25'));
  assert.ok(fs.readFileSync(f.ledger, "utf8").includes('"used_percent":50'));
});

void test("live publication retries a busy writer after the assets rename", async (t) => {
  const { runLiveProbeCommand } = await import("./entry-probe-live.ts");
  const f = fixture(t);
  const args = seed(f);
  const lock = f.ledger + LEDGER_LOCK;
  holdLockDb(lock).release();
  let held: ReturnType<typeof holdLockDb> | undefined;
  let contended = false;
  t.mock.method(DatabaseSync.prototype, "exec", function (this: DatabaseSync, sql: string) {
    try {
      exec.call(this, sql);
    } catch (error) {
      if (held && sql === "BEGIN IMMEDIATE") {
        contended = true;
        held.release();
      }
      throw error;
    }
  });
  try {
    const result = runLiveProbeCommand(args, {
      env: f.env,
      ops: {
        rename(from, to) {
          fs.renameSync(from, to);
          held = holdLockDb(lock);
        },
      },
    });
    assert.equal(result.status, "handled");
    assert.equal(result.exitCode, 0, result.stdout);
    assert.ok(contended);
    assert.equal(fs.readFileSync(f.ledger, "utf8").trim().split("\n").length, 1);
  } finally {
    held?.release();
  }
});

void test("legacy live callers defer before saving for either split sidecar", async (t) => {
  const { runLiveProbeCommand } = await import("./entry-probe-live.ts");
  for (const suffix of [".order", ".usage.jsonl"]) {
    const f = fixture(t);
    const args = seed(f);
    fs.writeFileSync(f.ledger + suffix, "");
    const before = fs.readdirSync(f.cwd);
    assert.deepEqual(runLiveProbeCommand(args, { env: f.env }), {
      status: "defer",
      reason: "split or ordered ledger",
    });
    assert.deepEqual(fs.readdirSync(f.cwd), before);
    assert.equal(fs.readFileSync(join(f.cwd, "assets.yaml"), "utf8"), f.assetsText);
  }
});

void test("an empty private lock is initialized by the first publication", (t) => {
  const f = fixture(t);
  fs.writeFileSync(f.ledger + LEDGER_LOCK, "", { mode: 0o600 });
  const publish = preflightQuotaHistory(f);
  assert.equal(fs.statSync(f.ledger + LEDGER_LOCK).size, 0);
  publish([row]);
  assert.ok(fs.statSync(f.ledger + LEDGER_LOCK).size > 0);
});
