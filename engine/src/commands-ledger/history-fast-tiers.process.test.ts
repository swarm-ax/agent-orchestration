import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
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

const orch = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url);
const cli = new URL("../cli.ts", import.meta.url);
const engineDir = new URL("../../", import.meta.url);

const tk = (thread: string): string => createHash("sha256").update(thread).digest("hex");
const line = (row: Record<string, unknown>): string => JSON.stringify(row) + "\n";

const selectRow = (ref: string): string =>
  line({
    event: "select",
    ts: "2026-12-01T00:00:00Z",
    ref,
    provider: "codex",
    model: "m",
    effort: "low",
    role: "implementer",
  });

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

type TreeEntry = {
  kind: string;
  mode: number;
  content: string;
};

function snapshotDir(dir: string): Record<string, TreeEntry> {
  const out: Record<string, TreeEntry> = {};
  for (const name of readdirSync(dir).sort()) {
    const full = join(dir, name);
    const st = lstatSync(full);
    if (st.isSymbolicLink()) {
      out[name] = { kind: "symlink", mode: st.mode & 0o777, content: readlinkSync(full) };
    } else if (st.isDirectory()) {
      out[name] = { kind: "dir", mode: st.mode & 0o777, content: "" };
    } else {
      out[name] = {
        kind: "file",
        mode: st.mode & 0o777,
        content: readFileSync(full).toString("hex"),
      };
    }
  }
  return out;
}

function restoreWritable(dir: string): void {
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore cleanup error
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

function makeBox(
  records: Record<string, string>,
  options: { repoPolicy?: string; setupLock?: (cfg: string, ledger: string) => void } = {},
): Box {
  const root = mkdtempSync(join(tmpdir(), "history-fast-tiers-"));
  chmodSync(root, 0o700);
  const cfg = join(root, "cfg");
  const cwd = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(cfg, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  const ao = join(state, "agent-orchestration");
  mkdirSync(ao, { mode: 0o700 });
  writeFileSync(join(ao, "host-id"), "host-test-0001\n");
  chmodSync(join(ao, "host-id"), 0o600);
  if (options.repoPolicy !== undefined) {
    mkdirSync(join(cwd, ".agents"), { recursive: true });
    writeFileSync(join(cwd, ".agents", "orchestration.md"), options.repoPolicy);
  }
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(assets, BASE_ASSETS);
  for (const [name, data] of Object.entries(records)) {
    writeFileSync(join(cfg, name), data);
  }
  options.setupLock?.(cfg, ledger);
  return { root, cfg, cwd, state, assets, ledger };
}

function dropBox(box: Box): void {
  restoreWritable(box.cfg);
  rmSync(box.root, { recursive: true, force: true });
}

function runEnv(box: Box, mode: "py" | "native" | "hybrid"): Record<string, string> {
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
  return env;
}

function invoke(box: Box, args: string[], mode: "py" | "native" | "hybrid") {
  const binary = mode === "py" ? "python3" : process.execPath;
  const argv =
    mode === "py" ? [orch.pathname, "history", ...args] : [cli.pathname, "history", ...args];
  const res = spawnSync(binary, argv, {
    cwd: box.cwd,
    env: runEnv(box, mode),
    encoding: "utf8",
    timeout: 10_000,
  });
  assert.ifError(res.error);
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

function assertNativeMatchesPython(
  args: string[],
  records: Record<string, string>,
  options: { repoPolicy?: string; setupLock?: (cfg: string, ledger: string) => void } = {},
): void {
  const pyBox = makeBox(records, options);
  const tsBox = makeBox(records, options);
  try {
    const py = invoke(pyBox, args, "py");
    const ts = invoke(tsBox, args, "native");
    assert.deepEqual([ts.code, ts.stdout, ts.stderr], [py.code, py.stdout, py.stderr]);
  } finally {
    dropBox(pyBox);
    dropBox(tsBox);
  }
}

function assertNativeDefers(
  args: string[],
  records: Record<string, string>,
  options: {
    repoPolicy?: string;
    setupLock?: (cfg: string, ledger: string) => void;
    checkTreeUnchanged?: boolean;
  } = {},
): void {
  const box = makeBox(records, options);
  try {
    const before = options.checkTreeUnchanged === true ? snapshotDir(box.cfg) : undefined;
    const ts = invoke(box, args, "native");
    assert.equal(ts.code, 1, `expected defer, got stdout=${ts.stdout} stderr=${ts.stderr}`);
    assert.ok(ts.stderr.includes("not ported to the engine"), ts.stderr);
    if (before !== undefined) {
      assert.deepEqual(snapshotDir(box.cfg), before);
    }
  } finally {
    dropBox(box);
  }
}

for (const args of [[], ["--usage"]] as string[][]) {
  const label = args.length === 0 ? "history" : "history --usage";

  void test(`${label}: answers recorded ultrafast run matching Python`, () => {
    assertNativeMatchesPython(
      args,
      { "ledger.jsonl": selectRow("PR-1") + usageRow({ provider: "codex" }) + frictionRow() },
      { setupLock: (_cfg, ledger) => createHealthyLock(ledger + ".write.lock.sqlite") },
    );
  });

  void test(`${label}: skips fast run outside --last window without touching lock`, () => {
    const box = makeBox({
      "ledger.jsonl":
        usageRow({ provider: "codex", tier_thread: "old-unrec" }) +
        usageRow({ provider: "codex", service_tier: "standard", tier_thread: "t-2" }),
    });
    const pyBox = makeBox({
      "ledger.jsonl":
        usageRow({ provider: "codex", tier_thread: "old-unrec" }) +
        usageRow({ provider: "codex", service_tier: "standard", tier_thread: "t-2" }),
    });
    try {
      const py = invoke(pyBox, [...args, "--last", "1"], "py");
      const ts = invoke(box, [...args, "--last", "1"], "native");
      assert.deepEqual([ts.code, ts.stdout, ts.stderr], [py.code, py.stdout, py.stderr]);
      assert.equal(readdirSync(box.cfg).includes(LOCK_NAME), false);
    } finally {
      dropBox(box);
      dropBox(pyBox);
    }
  });

  void test(`${label}: honors flag_unapproved_fast false in assets without touching lock`, () => {
    const box = makeBox({
      "assets.yaml": "providers: []\npreferences:\n  usage: {flag_unapproved_fast: false}\n",
      "ledger.jsonl": usageRow({ provider: "codex" }),
    });
    const pyBox = makeBox({
      "assets.yaml": "providers: []\npreferences:\n  usage: {flag_unapproved_fast: false}\n",
      "ledger.jsonl": usageRow({ provider: "codex" }),
    });
    try {
      const py = invoke(pyBox, args, "py");
      const ts = invoke(box, args, "native");
      assert.deepEqual([ts.code, ts.stdout, ts.stderr], [py.code, py.stdout, py.stderr]);
      assert.equal(readdirSync(box.cfg).includes(LOCK_NAME), false);
    } finally {
      dropBox(box);
      dropBox(pyBox);
    }
  });

  void test(`${label}: repo policy Usage.flag_unapproved_fast true overrides assets false`, () => {
    assertNativeMatchesPython(
      args,
      {
        "assets.yaml": "providers: []\npreferences:\n  usage: {flag_unapproved_fast: false}\n",
        "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow(),
      },
      {
        repoPolicy: '- Usage: {"flag_unapproved_fast": true}\n',
        setupLock: (_cfg, ledger) => createHealthyLock(ledger + ".write.lock.sqlite"),
      },
    );
  });

  void test(`${label}: repo policy Usage.flag_unapproved_fast false overrides assets true`, () => {
    assertNativeMatchesPython(
      args,
      {
        "ledger.jsonl": usageRow({ provider: "codex" }),
      },
      { repoPolicy: '- Usage: {"flag_unapproved_fast": false}\n' },
    );
  });

  void test(`${label}: defers unrecorded fast run without creating lock`, () => {
    assertNativeDefers(
      args,
      { "ledger.jsonl": usageRow({ provider: "codex" }) },
      { checkTreeUnchanged: true },
    );
  });

  void test(`${label}: defers non-empty approved_fast without creating lock`, () => {
    assertNativeDefers(
      args,
      {
        "assets.yaml":
          "providers: []\npreferences:\n  approved_fast:\n    - target: codex\n      until: 2030-01-01\n  usage: {flag_unapproved_fast: true}\n",
        "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow(),
      },
      { checkTreeUnchanged: true },
    );
  });

  void test(`${label}: defers non-ASCII tier_thread without creating lock`, () => {
    assertNativeDefers(
      args,
      { "ledger.jsonl": usageRow({ provider: "codex", tier_thread: "t-ñ" }) },
      { checkTreeUnchanged: true },
    );
  });

  void test(`${label}: defers pool ID with slash without creating lock`, () => {
    assertNativeDefers(
      args,
      { "ledger.jsonl": usageRow({ provider: "my/pool" }) + frictionRow() },
      { checkTreeUnchanged: true },
    );
  });

  // R1 flex shapes
  const flexDeferCases: [string, Record<string, string>][] = [
    [
      "codex + flex",
      { "ledger.jsonl": usageRow({ provider: "codex", service_tier: "flex" }) + frictionRow() },
    ],
    [
      "openai + flex",
      { "ledger.jsonl": usageRow({ provider: "openai", service_tier: "flex" }) + frictionRow() },
    ],
    [
      "claude + flex",
      { "ledger.jsonl": usageRow({ provider: "claude", service_tier: "flex" }) + frictionRow() },
    ],
    [
      "anthropic + flex",
      { "ledger.jsonl": usageRow({ provider: "anthropic", service_tier: "flex" }) + frictionRow() },
    ],
    [
      "pool-1 (probe.kind: codex) + flex",
      {
        "assets.yaml":
          "providers:\n  - id: pool-1\n    probe: {kind: codex}\npreferences:\n  usage: {flag_unapproved_fast: true}\n",
        "ledger.jsonl": usageRow({ provider: "pool-1", service_tier: "flex" }) + frictionRow(),
      },
    ],
    [
      "source: t3 + provider: pool-x + provider_driver: codex + flex",
      {
        "ledger.jsonl":
          usageRow({
            source: "t3",
            provider: "pool-x",
            provider_driver: "codex",
            service_tier: "flex",
          }) + frictionRow(),
      },
    ],
    [
      "source: claude + provider: CODEX + flex",
      {
        "ledger.jsonl":
          usageRow({ source: "claude", provider: "CODEX", service_tier: "flex" }) + frictionRow(),
      },
    ],
    [
      "source: codex (no provider) + sole Codex pool named claude + flex",
      {
        "assets.yaml":
          "providers:\n  - id: claude\n    probe: {kind: codex}\npreferences:\n  usage: {flag_unapproved_fast: true}\n",
        "ledger.jsonl": usageRow({ source: "codex", service_tier: "flex" }) + frictionRow(),
      },
    ],
  ];

  for (const [name, records] of flexDeferCases) {
    void test(`${label} R1: defers ${name}`, () => {
      assertNativeDefers(args, records, { checkTreeUnchanged: true });
    });
  }

  // R2 catalog.local.yaml shapes
  const r2Cases: [string, Record<string, string>][] = [
    [
      "standard_service_tiers removing flex",
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {standard_service_tiers: [default, standard, auto]}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "ultrafast" }) + frictionRow(),
      },
    ],
    [
      "standard_service_tiers adding priority",
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {standard_service_tiers: [default, standard, flex, auto, priority]}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "priority" }) + frictionRow(),
      },
    ],
    [
      "quirks: {codex: {}, openai: {}}",
      {
        "catalog.local.yaml": "quirks:\n  codex: {}\n  openai: {}\n",
        "ledger.jsonl": usageRow({ provider: "codex", service_tier: "ultrafast" }) + frictionRow(),
      },
    ],
  ];

  for (const [name, records] of r2Cases) {
    void test(`${label} R2: defers ${name}`, () => {
      assertNativeDefers(args, records, { checkTreeUnchanged: true });
    });
  }
}

void test("history --usage R1: keeps native rc=0 for source: t3 + provider_driver: codex + flex (no provider)", () => {
  assertNativeMatchesPython(["--usage"], {
    "ledger.jsonl":
      usageRow({ source: "t3", provider_driver: "codex", service_tier: "flex" }) + frictionRow(),
  });
});

// R3: 9 write-lock twin-copy cases (all friction already recorded)
const r3Records = { "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow() };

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

function lockShape(dir: string): Record<string, { kind: string; mode: number; content: string }> {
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

for (const [name, setupLock] of r3TwinCases) {
  void test(`history R3 twin-copy: ${name}`, () => {
    const pyBox = makeBox(r3Records, { setupLock });
    const hyBox = makeBox(r3Records, { setupLock });
    const naBox = makeBox(r3Records, { setupLock });
    try {
      const py = invoke(pyBox, [], "py");
      const hy = invoke(hyBox, [], "hybrid");
      assert.deepEqual([hy.code, hy.stdout, hy.stderr], [py.code, py.stdout, py.stderr]);
      // Restore perms before snapshotting ro parent dir contents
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
        // Re-apply 0555 for native defer check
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
  // Read before opening `holder`: closing any fd to the inode drops POSIX fcntl locks on it.
  const before = readFileSync(lockPath);
  const holder = new DatabaseSync(lockPath);
  try {
    holder.exec("BEGIN IMMEDIATE");
    // `invoke` enforces a 10s timeout, proving single-attempt `tryLockDb` does not wait 30s.
    const na = invoke(box, [], "native");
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
