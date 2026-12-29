import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import {
  EMPTY_ASSETS,
  NOW,
  fixture,
  jsonl,
  quarantine,
  snapshot,
  type Fixture,
} from "../../../tooling/process-fixtures/probe-capabilities.fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { node } from "../../slice-router/probe-harness.fixture.ts";
import { runProbeCommand } from "./entry.ts";

const ORCH = fileURLToPath(
  new URL("../../../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);
const CLI = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const READ_ADV = "advisory: restore read access to the ledger and rerun probe --capabilities";
const WRITE_ADV =
  "advisory: quota history could not be saved; restore ledger access and rerun probe";
const RESET = "2026-12-25T16:00:00+00:00";
const FAST_EXPIRED =
  "preferences:\n  approved_fast: [{target: work, until: 2026-12-24T12:00:00Z}]\n";
const BASE_ARGS = [
  "--assets",
  "assets.yaml",
  "--ledger",
  "ledger.jsonl",
  "--now",
  NOW,
  "--capabilities",
];
const SAMPLE_OK = { used_percent: 42, window: "5h", resets_at: RESET };
const SAMPLE_EXHAUSTED = { used_percent: 100, window: "5h", resets_at: RESET };

function fileTree(root: string): Record<string, [string, Buffer | string]> {
  const out: Record<string, [string, Buffer | string]> = {};
  const walk = (dir: string) => {
    for (const name of readdirSync(dir).sort()) {
      const full = join(dir, name);
      const st = lstatSync(full);
      const rel = full.slice(root.length + 1);
      if (st.isDirectory()) walk(full);
      else if (st.isFile()) {
        if (name.endsWith(".lock.sqlite")) out[rel] = [(st.mode & 0o777).toString(8), "sqlite"];
        else {
          try {
            out[rel] = [(st.mode & 0o777).toString(8), readFileSync(full)];
          } catch {
            out[rel] = [(st.mode & 0o777).toString(8), `unreadable:${st.size}`];
          }
        }
      } else out[rel] = ["special", Buffer.alloc(0)];
    }
  };
  walk(root);
  return out;
}

function cliEnv(box: Fixture, extra?: Record<string, string>): NodeJS.ProcessEnv {
  return {
    ...box.env,
    AGENT_ORCHESTRATION_ASSETS: join(box.cwd, "assets.yaml"),
    AGENT_ORCHESTRATION_HARNESS: "t3",
    AO_ENGINE: "ts",
    AO_ALLOW_PYTHON: "0",
    AO_NO_DAEMON: "1",
    AO_OFFLINE: "1",
    AO_HOST_ID: "p17-test",
    ...extra,
  };
}

function runPy(box: Fixture, args: readonly string[], extra?: Record<string, string>) {
  const res = spawnSync("python3", ["-I", "-B", ORCH, "probe", ...args], {
    cwd: box.cwd,
    env: { ...box.env, AGENT_ORCHESTRATION_HARNESS: "t3", AO_HOST_ID: "p17-test", ...extra },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(res.error);
  return { status: res.status, stdout: res.stdout, stderr: res.stderr };
}

function runSampled(
  box: Fixture,
  args: readonly string[],
  result: Record<string, unknown>,
  onSample?: () => void,
  onQuotaSamples?: () => void,
) {
  let calls = 0;
  const sample = () => {
    calls++;
    onSample?.();
    return { ok: true as const, result };
  };
  const out = runProbeCommand(args, {
    cwd: box.cwd,
    env: { ...box.env, AGENT_ORCHESTRATION_HARNESS: "t3", AO_HOST_ID: "p17-test" },
    samplers: { claude: sample, codex: sample, antigravity: sample },
    ...(onQuotaSamples === undefined ? {} : { onQuotaSamples }),
  });
  return { out, calls };
}

function epermHook(ledgerSuffix: string): string {
  const src = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const origOpen = fs.openSync;
    fs.openSync = function (p, ...rest) {
      if (String(p).endsWith(${JSON.stringify(ledgerSuffix)})) {
        const err = new Error("EPERM");
        err.code = "EPERM";
        throw err;
      }
      return origOpen.call(this, p, ...rest);
    };
    syncBuiltinESMExports();
  `;
  return `--import=data:text/javascript,${encodeURIComponent(src)}`;
}

void test("invalidfast-cap saves expiry, emits read advisory once, preserves ledger bytes and mode", (t) => {
  for (const cache of ["0", "1"]) {
    const oracle = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
    const engine = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
    for (const box of [oracle, engine])
      writeFileSync(join(box.cwd, "ledger.jsonl"), Buffer.from([0xff]));
    const py = runPy(oracle, BASE_ARGS, { AO_LEDGER_CACHE: cache });
    const ts = node(
      ["probe", ...BASE_ARGS],
      engine.cwd,
      cliEnv(engine, { AO_LEDGER_CACHE: cache }),
    );
    assert.equal(py.status, 0, py.stderr);
    assert.deepEqual(ts, py);
    assert.ok(
      ts.stdout.includes("expired approval: approved_fast work (until 2026-12-24T12:00:00+00:00)"),
    );
    assert.equal(ts.stdout.split(READ_ADV).length - 1, 1);
    assert.ok(ts.stdout.includes("action: no provider was probed; run select to apply them"));
    assert.deepEqual(fileTree(engine.cwd), fileTree(oracle.cwd));
    assert.ok(readFileSync(join(engine.cwd, "assets.yaml"), "utf8").includes("approved_fast: []"));
  }
});

void test("EACCES on ledger file or unreadable dir persists expiry and matches Python", (t) => {
  if (process.geteuid?.() === 0) return;
  for (const [label, isFile, mode] of [
    ["file-000", true, 0o000],
    ["dir-000", false, 0o000],
    ["dir-600", false, 0o600],
  ] as const) {
    const oracle = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
    const engine = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
    const rel = isFile ? "ledger.jsonl" : "sub/ledger.jsonl";
    const restore: string[] = [];
    try {
      for (const box of [oracle, engine]) {
        const target = join(box.cwd, isFile ? "ledger.jsonl" : "sub");
        if (isFile) writeFileSync(target, jsonl(quarantine()));
        else mkdirSync(target);
        chmodSync(target, mode);
        restore.push(target);
      }
      const args = ["--assets", "assets.yaml", "--ledger", rel, "--now", NOW, "--capabilities"];
      const py = runPy(oracle, args);
      const ts = node(["probe", ...args], engine.cwd, cliEnv(engine));
      assert.equal(py.status, 0, `${label}: ${py.stderr}`);
      assert.deepEqual(ts, py, label);
      assert.equal(ts.stdout.split(READ_ADV).length - 1, 1, label);
      assert.deepEqual(
        readFileSync(join(engine.cwd, "assets.yaml")),
        readFileSync(join(oracle.cwd, "assets.yaml")),
        label,
      );
      assert.equal(
        lstatSync(join(engine.cwd, "assets.yaml")).mode & 0o777,
        lstatSync(join(oracle.cwd, "assets.yaml")).mode & 0o777,
        label,
      );
    } finally {
      for (const p of restore) if (existsSync(p)) chmodSync(p, 0o700);
    }
  }
  // dir-300 (search bit, no list bit): readdirSync returns EACCES; Node saves expiry and emits read advisory.
  const dirBox = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
  const sub = join(dirBox.cwd, "sub");
  mkdirSync(sub);
  chmodSync(sub, 0o300);
  try {
    const res = node(
      [
        "probe",
        "--assets",
        "assets.yaml",
        "--ledger",
        "sub/ledger.jsonl",
        "--now",
        NOW,
        "--capabilities",
      ],
      dirBox.cwd,
      cliEnv(dirBox),
    );
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout.split(READ_ADV).length - 1, 1);
    assert.ok(readFileSync(join(dirBox.cwd, "assets.yaml"), "utf8").includes("approved_fast: []"));
  } finally {
    if (existsSync(sub)) chmodSync(sub, 0o700);
  }
});

void test("EPERM on ledger read persists expiry and emits read advisory once", (t) => {
  const engine = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
  writeFileSync(join(engine.cwd, "ledger.jsonl"), jsonl(quarantine()));
  const res = spawnSync(process.execPath, [epermHook("ledger.jsonl"), CLI, "probe", ...BASE_ARGS], {
    cwd: engine.cwd,
    env: cliEnv(engine),
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.ifError(res.error);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.split(READ_ADV).length - 1, 1);
  assert.ok(readFileSync(join(engine.cwd, "assets.yaml"), "utf8").includes("approved_fast: []"));
  assert.deepEqual(
    readFileSync(join(engine.cwd, "ledger.jsonl")),
    Buffer.from(jsonl(quarantine())),
  );
});

void test("invalid UTF-8 with live sampling preserves sample, exit code, and single history write", (t) => {
  const box = fixture(t, EMPTY_ASSETS + "  - id: claude\n" + FAST_EXPIRED);
  mkdirSync(join(box.cwd, ".claude"));
  const ledger = join(box.cwd, "ledger.jsonl");
  writeFileSync(ledger, Buffer.from([0xff]));
  const { out, calls } = runSampled(
    box,
    [...BASE_ARGS, "--available", "claude:m"],
    SAMPLE_EXHAUSTED,
  );
  assert.equal(out.status, "handled");
  assert.equal(out.exitCode, 4, out.stdout + out.stderr);
  assert.equal(out.stderr, "");
  assert.equal(calls, 1);
  assert.equal(out.stdout.split(READ_ADV).length - 1, 1);
  const after = readFileSync(join(box.cwd, "assets.yaml"), "utf8");
  assert.ok(after.includes("approved_fast: []"));
  assert.ok(after.includes("status: exhausted"));
  assert.ok(after.includes("used_percent: 100"));
  assert.equal(readFileSync(ledger).subarray(1).toString("utf8").trim().split("\n").length, 1);
});

void test("late read failure emits advisory after reset-link updates and before followups and action", (t) => {
  const yaml =
    EMPTY_ASSETS +
    `  - id: claude
preferences:
  approved_fast:
    - {target: claude, until: next-reset}
    - {target: stale, until: 2026-12-24T12:00:00Z}
followups:
  - {kind: review, ref: claude, needs: {min_tier: low}}
`;
  const box = fixture(t, yaml);
  mkdirSync(join(box.cwd, ".claude"));
  const ledger = join(box.cwd, "ledger.jsonl");
  writeFileSync(ledger, jsonl(quarantine("claude")));
  let historyWrites = 0;
  const { out, calls } = runSampled(
    box,
    [...BASE_ARGS, "--available", "claude:m"],
    SAMPLE_OK,
    undefined,
    () => {
      historyWrites++;
      writeFileSync(ledger, Buffer.from([0xff]));
    },
  );
  assert.equal(out.status, "handled");
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.equal(calls, 1);
  assert.equal(historyWrites, 1);
  assert.equal(out.stdout.split(READ_ADV).length - 1, 1);
  const expiredAt = out.stdout.indexOf("expired approval: approved_fast stale");
  const advAt = out.stdout.indexOf(READ_ADV);
  const actionAt = out.stdout.indexOf("action: ");
  assert.ok(expiredAt >= 0 && advAt > expiredAt && actionAt > advAt, out.stdout);
  const saved = readFileSync(join(box.cwd, "assets.yaml"), "utf8");
  assert.ok(saved.includes(RESET), saved);
  assert.ok(!saved.includes("stale"), saved);
});

void test("bad redirect, FIFO, ambiguous rollup, and split ledger reject or defer before effects", (t) => {
  const cases: readonly [string, (box: Fixture) => string, number][] = [
    [
      "symlink",
      (box) => {
        writeFileSync(join(box.cwd, "real.jsonl"), jsonl(quarantine()));
        symlinkSync("real.jsonl", join(box.cwd, "ledger.jsonl"));
        return "ledger.jsonl";
      },
      75,
    ],
    [
      "eloop",
      (box) => {
        symlinkSync("b", join(box.cwd, "a"));
        symlinkSync("a", join(box.cwd, "b"));
        return "a/ledger.jsonl";
      },
      75,
    ],
    [
      "enotdir",
      (box) => {
        writeFileSync(join(box.cwd, "file"), "x");
        return "file/ledger.jsonl";
      },
      75,
    ],
    [
      "fifo",
      (box) => {
        spawnSync("mkfifo", [join(box.cwd, "ledger.jsonl")]);
        return "ledger.jsonl";
      },
      75,
    ],
    [
      "unpublished-rollup",
      (box) => {
        writeFileSync(join(box.cwd, "ledger.jsonl.rollup.pending"), "x");
        return "ledger.jsonl";
      },
      75,
    ],
    [
      "split",
      (box) => {
        writeFileSync(join(box.cwd, "ledger.jsonl.order"), "");
        return "ledger.jsonl";
      },
      1,
    ],
  ];
  for (const [name, setup, expectedCode] of cases) {
    const box = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
    const led = setup(box);
    const before = snapshot(box.cwd);
    const res = node(
      ["probe", "--assets", "assets.yaml", "--ledger", led, "--now", NOW, "--capabilities"],
      box.cwd,
      cliEnv(box),
    );
    assert.equal(res.status, 1, `${name}: ${res.stdout}${res.stderr}`);
    assert.ok(!res.stdout.includes(READ_ADV), name);
    assert.deepEqual(snapshot(box.cwd), before, name);
    assert.ok(!existsSync(join(box.cwd, "assets.yaml.lock.sqlite")), name);
    if (expectedCode === 75) {
      const r = runProbeCommand(
        ["--assets", "assets.yaml", "--ledger", led, "--now", NOW, "--capabilities"],
        { cwd: box.cwd, env: { ...box.env, AGENT_ORCHESTRATION_HARNESS: "t3" } },
      );
      assert.equal(r.status, "defer", name);
    }
  }
});

void test("late unsafe ledger after sampling stops with exit 1 instead of deferring or faking read advisory", (t) => {
  for (const [mutation, expectedMsg] of [
    ["symlink", "probe stopped while reading capability evidence"],
    ["unpublished-rollup", "probe stopped while reading capability evidence"],
    ["split", "split or ordered quota history is unsupported"],
  ] as const) {
    const box = fixture(t, EMPTY_ASSETS + "  - id: claude\n");
    mkdirSync(join(box.cwd, ".claude"));
    const ledger = join(box.cwd, "ledger.jsonl");
    writeFileSync(ledger, "");
    const { out } = runSampled(
      box,
      [...BASE_ARGS, "--available", "claude:m"],
      SAMPLE_OK,
      undefined,
      () => {
        if (mutation === "symlink") {
          writeFileSync(ledger + ".target", "");
          symlinkSync(ledger + ".target", ledger + ".link");
          renameSync(ledger + ".link", ledger);
        } else if (mutation === "unpublished-rollup") {
          writeFileSync(ledger + ".rollup.pending", "x");
        } else {
          writeFileSync(ledger + ".order", "");
        }
      },
    );
    assert.equal(out.status, "handled", mutation);
    assert.equal(out.exitCode, 1, `${mutation}: ${out.stdout}${out.stderr}`);
    assert.ok(!out.stdout.includes(READ_ADV), `${mutation}: ${out.stdout}`);
    assert.ok(out.stdout.includes(expectedMsg), `${mutation}: ${out.stdout}`);
    assert.ok(readFileSync(join(box.cwd, "assets.yaml"), "utf8").includes("used_percent: 42"));
  }
});

void test("history write failure keeps write advisory distinct from quarantine read advisory", (t) => {
  if (process.geteuid?.() === 0) return;
  const box = fixture(t, EMPTY_ASSETS + "  - id: claude\n");
  mkdirSync(join(box.cwd, ".claude"));
  const ledger = join(box.cwd, "ledger.jsonl");
  writeFileSync(ledger, jsonl(quarantine("claude")));
  t.after(() => {
    if (existsSync(ledger)) chmodSync(ledger, 0o600);
  });
  const { out } = runSampled(box, [...BASE_ARGS, "--available", "claude:m"], SAMPLE_OK, () => {
    chmodSync(ledger, 0o444);
  });
  assert.equal(out.status, "handled");
  assert.equal(out.exitCode, 0, out.stdout + out.stderr);
  assert.ok(out.stdout.includes(WRITE_ADV), out.stdout);
  assert.ok(out.stdout.includes("effort quarantined"), out.stdout);
  assert.ok(!out.stdout.includes(READ_ADV), out.stdout);
});

void test("cache participation and --fresh keep existing admission boundaries", (t) => {
  // cache enabled + sidecar present + invalid UTF-8 => defers before effects
  const cached = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
  writeFileSync(join(cached.cwd, "ledger.jsonl"), Buffer.from([0xff]));
  writeFileSync(join(cached.cwd, "ledger.jsonl.selection-cache.json"), "{}");
  const beforeCached = snapshot(cached.cwd);
  const resCached = node(
    ["probe", ...BASE_ARGS],
    cached.cwd,
    cliEnv(cached, { AO_LEDGER_CACHE: "1" }),
  );
  assert.notEqual(resCached.status, 0);
  assert.deepEqual(snapshot(cached.cwd), beforeCached);

  // cache disabled + stale sidecar + --fresh + invalid UTF-8 => ignores sidecar, saves expiry, matches Python
  const offOracle = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
  const offEngine = fixture(t, EMPTY_ASSETS + FAST_EXPIRED);
  for (const box of [offOracle, offEngine]) {
    writeFileSync(join(box.cwd, "ledger.jsonl"), Buffer.from([0xff]));
    writeFileSync(join(box.cwd, "ledger.jsonl.selection-cache.json"), "{}");
  }
  const pyOff = runPy(offOracle, [...BASE_ARGS, "--fresh"], { AO_LEDGER_CACHE: "0" });
  const tsOff = node(
    ["probe", ...BASE_ARGS, "--fresh"],
    offEngine.cwd,
    cliEnv(offEngine, { AO_LEDGER_CACHE: "0" }),
  );
  assert.deepEqual(tsOff, pyOff);
  assert.ok(tsOff.stdout.includes(READ_ADV));
  assert.deepEqual(fileTree(offEngine.cwd), fileTree(offOracle.cwd));

  // cache enabled + --fresh + invalid UTF-8 (inert assets) => preserves cold publication boundary
  const freshBox = fixture(t, EMPTY_ASSETS);
  writeFileSync(join(freshBox.cwd, "ledger.jsonl"), Buffer.from([0xff]));
  const beforeFresh = snapshot(freshBox.cwd);
  const resFresh = node(
    ["probe", ...BASE_ARGS, "--fresh"],
    freshBox.cwd,
    cliEnv(freshBox, { AO_LEDGER_CACHE: "1" }),
  );
  assert.notEqual(resFresh.status, 0);
  assert.deepEqual(snapshot(freshBox.cwd), beforeFresh);
});

void test("idle-cap and default-cap stay write-free across absent, unreadable, busy, and concurrent lock states", async (t: TestContext) => {
  for (const isDefault of [false, true]) {
    for (const lockState of ["absent", "unreadable", "busy", "concurrent"]) {
      if (lockState === "unreadable" && process.geteuid?.() === 0) continue;
      const box = fixture(t);
      const dir = isDefault ? join(box.cwd, ".config/agent-orchestration") : box.cwd;
      mkdirSync(dir, { recursive: true });
      const assets = join(dir, "assets.yaml");
      const ledger = join(dir, "ledger.jsonl");
      writeFileSync(assets, EMPTY_ASSETS);
      writeFileSync(ledger, jsonl(quarantine()));
      const lock = assets + ".lock.sqlite";
      const args = isDefault ? ["--capabilities", "--now", NOW] : BASE_ARGS;
      const env = cliEnv(box);
      if (isDefault) delete env.AGENT_ORCHESTRATION_ASSETS;
      let holder: ReturnType<typeof spawn> | undefined;
      if (lockState === "unreadable") {
        writeFileSync(lock, "locked");
        chmodSync(lock, 0o000);
        t.after(() => {
          if (existsSync(lock)) chmodSync(lock, 0o600);
        });
      } else if (lockState === "busy" || lockState === "concurrent") {
        // Pre-initialize lock with mode 0o600, user_version=1, guard(id=1) as orch does.
        const init = runPy(box, [
          "--assets",
          assets,
          "--ledger",
          ledger,
          "--now",
          NOW,
          "--capabilities",
        ]);
        assert.equal(init.status, 0, init.stderr);
        const script =
          lockState === "busy"
            ? "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('BEGIN EXCLUSIVE'); print('ready',flush=True); sys.stdin.read()"
            : "import sqlite3,sys; c=sqlite3.connect(sys.argv[1]); c.execute('BEGIN IMMEDIATE'); c.execute('UPDATE guard SET id=1 WHERE id=1'); print('ready',flush=True); sys.stdin.read()";
        holder = spawn("python3", ["-c", script, lock], { stdio: ["pipe", "pipe", "pipe"] });
        t.after(() => holder?.kill("SIGKILL"));
        await new Promise<void>((resolveReady, rejectReady) => {
          holder?.stdout?.once("data", () => resolveReady());
          holder?.once("exit", (code) =>
            rejectReady(new Error(`lock holder exited ${String(code)}`)),
          );
        });
      }
      const before = fileTree(box.cwd);
      const res = node(["probe", ...args], box.cwd, env);
      if (lockState === "unreadable") {
        assert.equal(res.status, 1, `${isDefault}/${lockState}: ${res.stdout}${res.stderr}`);
      } else {
        assert.equal(res.status, 0, `${isDefault}/${lockState}: ${res.stdout}${res.stderr}`);
        assert.ok(res.stdout.includes("effort quarantined"));
      }
      assert.deepEqual(fileTree(box.cwd), before);
      if (lockState === "absent") assert.ok(!existsSync(lock));
      holder?.kill("SIGKILL");
    }
  }
});
