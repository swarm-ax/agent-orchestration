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

function createHealthyLock(path: string): void {
  const db = new DatabaseSync(path);
  db.exec(
    "CREATE TABLE guard(id INTEGER PRIMARY KEY CHECK(id=1)); INSERT INTO guard VALUES(1); PRAGMA user_version=1;",
  );
  db.close();
  chmodSync(path, 0o600);
}

function snapshotTree(dir: string): Record<string, { kind: string; mode: number; body: string }> {
  const out: Record<string, { kind: string; mode: number; body: string }> = {};
  const walk = (base: string, rel: string): void => {
    for (const name of readdirSync(base).sort()) {
      const full = join(base, name);
      const key = rel === "" ? name : `${rel}/${name}`;
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        out[key] = { kind: "symlink", mode: st.mode & 0o777, body: readlinkSync(full) };
      } else if (st.isDirectory()) {
        out[key] = { kind: "dir", mode: st.mode & 0o777, body: "" };
        walk(full, key);
      } else {
        out[key] = {
          kind: "file",
          mode: st.mode & 0o777,
          body: readFileSync(full).toString("hex"),
        };
      }
    }
  };
  walk(dir, "");
  return out;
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
  options: { seedHostId?: boolean; withLock?: boolean } = {},
): Box {
  const root = mkdtempSync(join(tmpdir(), "history-fast-r2-"));
  chmodSync(root, 0o700);
  const cfg = join(root, "cfg");
  const cwd = join(root, "repo");
  const state = join(root, "state");
  mkdirSync(cfg, { mode: 0o700 });
  mkdirSync(cwd, { mode: 0o700 });
  mkdirSync(state, { mode: 0o700 });
  if (options.seedHostId === true) {
    const ao = join(state, "agent-orchestration");
    mkdirSync(ao, { mode: 0o700 });
    writeFileSync(join(ao, "host-id"), "host-test-0001\n");
    chmodSync(join(ao, "host-id"), 0o600);
  }
  const assets = join(cfg, "assets.yaml");
  const ledger = join(cfg, "ledger.jsonl");
  writeFileSync(assets, BASE_ASSETS);
  for (const [name, data] of Object.entries(records)) writeFileSync(join(cfg, name), data);
  if (options.withLock === true) createHealthyLock(ledger + ".write.lock.sqlite");
  return { root, cfg, cwd, state, assets, ledger };
}

function invoke(box: Box, args: string[], mode: "py" | "native" | "hybrid") {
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
    { cwd: box.cwd, env, encoding: "utf8", timeout: 10_000 },
  );
  assert.ifError(res.error);
  return { code: res.status, stdout: res.stdout, stderr: res.stderr };
}

// F2: formatting/metric defers must happen BEFORE tryLockDb creates a lock file.
void test("F2: history defers non-ASCII effective model without creating lock", () => {
  const box = makeBox(
    {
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
    },
    { seedHostId: true },
  );
  try {
    const beforeCfg = snapshotTree(box.cfg);
    const beforeState = snapshotTree(box.state);
    const na = invoke(box, [], "native");
    assert.equal(na.code, 1, `expected defer, got stdout=${na.stdout}`);
    assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    assert.deepEqual(snapshotTree(box.cfg), beforeCfg);
    assert.deepEqual(snapshotTree(box.state), beforeState);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

void test("F2: history --usage defers unsafe integer metric without creating lock", () => {
  const box = makeBox(
    {
      "ledger.jsonl":
        usageRow({ provider: "codex", usage: { usd: { value: 2 ** 53 } } }) + frictionRow(),
    },
    { seedHostId: true },
  );
  try {
    const beforeCfg = snapshotTree(box.cfg);
    const beforeState = snapshotTree(box.state);
    const na = invoke(box, ["--usage"], "native");
    assert.equal(na.code, 1, `expected defer, got stdout=${na.stdout}`);
    assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    assert.deepEqual(snapshotTree(box.cfg), beforeCfg);
    assert.deepEqual(snapshotTree(box.state), beforeState);
  } finally {
    rmSync(box.root, { recursive: true, force: true });
  }
});

// F3: fresh XDG_STATE_HOME (missing host-id) must defer natively and match Python full tree in hybrid.
void test("F3: fresh XDG_STATE_HOME defers natively leaving cfg and state untouched", () => {
  const records = { "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow() };
  const pyBox = makeBox(records);
  const hyBox = makeBox(records);
  const naBox = makeBox(records);
  try {
    const beforeCfg = snapshotTree(naBox.cfg);
    const beforeState = snapshotTree(naBox.state);
    const na = invoke(naBox, [], "native");
    assert.equal(na.code, 1, `expected defer on fresh XDG_STATE_HOME, got stdout=${na.stdout}`);
    assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    assert.deepEqual(snapshotTree(naBox.cfg), beforeCfg);
    assert.deepEqual(snapshotTree(naBox.state), beforeState);

    const py = invoke(pyBox, [], "py");
    const hy = invoke(hyBox, [], "hybrid");
    assert.deepEqual([hy.code, hy.stdout, hy.stderr], [py.code, py.stdout, py.stderr]);
    assert.deepEqual(
      Object.keys(snapshotTree(hyBox.state)).sort(),
      Object.keys(snapshotTree(pyBox.state)).sort(),
    );
    assert.deepEqual(
      Object.keys(snapshotTree(hyBox.cfg)).sort(),
      Object.keys(snapshotTree(pyBox.cfg)).sort(),
    );
  } finally {
    rmSync(pyBox.root, { recursive: true, force: true });
    rmSync(hyBox.root, { recursive: true, force: true });
    rmSync(naBox.root, { recursive: true, force: true });
  }
});

// F4: source: t3 + provider_driver: claude (no provider) + flex must defer in both views.
for (const args of [[], ["--usage"]] as string[][]) {
  const label = args.length === 0 ? "history" : "history --usage";
  void test(`F4: ${label} defers source: t3 + provider_driver: claude + flex (no provider)`, () => {
    const box = makeBox(
      {
        "ledger.jsonl":
          usageRow({ source: "t3", provider_driver: "claude", service_tier: "flex" }) +
          frictionRow(),
      },
      { seedHostId: true, withLock: true },
    );
    try {
      const na = invoke(box, args, "native");
      assert.equal(na.code, 1, `expected defer, got stdout=${na.stdout}`);
      assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  // F5: codex quirk override preserving standard_service_tiers while changing fast_quota_multiplier must defer.
  void test(`F5: ${label} defers codex quirk changing fast_quota_multiplier`, () => {
    const box = makeBox(
      {
        "catalog.local.yaml":
          "quirks:\n  codex: {fast_quota_multiplier: 9, standard_service_tiers: [default, standard, flex, auto], t3_tier_option: serviceTier}\n",
        "ledger.jsonl": usageRow({ provider: "codex" }) + frictionRow(),
      },
      { seedHostId: true, withLock: true },
    );
    try {
      const na = invoke(box, args, "native");
      assert.equal(na.code, 1, `expected defer, got stdout=${na.stdout}`);
      assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });

  // F6: non-ASCII service_tier (e.g. "ſtandard") case-folds to "standard" in Python, so with
  // friction recorded JS must defer instead of emitting a false fast-run note.
  void test(`F6: ${label} defers non-ASCII service_tier "ſtandard" without creating lock`, () => {
    const box = makeBox(
      {
        "ledger.jsonl":
          usageRow({ provider: "codex", service_tier: "\u017ftandard" }) + frictionRow(),
      },
      { seedHostId: true },
    );
    try {
      const beforeCfg = snapshotTree(box.cfg);
      const beforeState = snapshotTree(box.state);
      const na = invoke(box, args, "native");
      assert.equal(na.code, 1, `expected defer, got stdout=${na.stdout}`);
      assert.ok(na.stderr.includes("not ported to the engine"), na.stderr);
      assert.deepEqual(snapshotTree(box.cfg), beforeCfg);
      assert.deepEqual(snapshotTree(box.state), beforeState);
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
}
