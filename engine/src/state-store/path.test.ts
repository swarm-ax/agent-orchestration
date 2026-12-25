// S1 default lineage.db path resolution tests (T1, T2, T3, T4, T5, T6, T15, T18).
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { canonicalPath, resolveLineageStorePath } from "./entry.ts";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "ao-s1-path-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

function makeHome(name: string): { home: string; cfg: string } {
  const home = join(ROOT, name);
  const cfg = join(home, ".config", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  return { home, cfg };
}

void test("T1: default precedence resolves <HOME>/.config/agent-orchestration/lineage.db without touching state.db", () => {
  const { home, cfg } = makeHome("t1-home");
  const env = { HOME: home };
  const expected = join(cfg, "lineage.db");
  const reviewRound = resolveLineageStorePath({
    env,
    cwd: home,
    ledgerPath: join(cfg, "ledger.jsonl"),
  });
  const landCheck = resolveLineageStorePath({
    env,
    cwd: home,
    assetsPath: join(cfg, "assets.yaml"),
  });
  const reviewPack = resolveLineageStorePath({ env, cwd: home });
  for (const res of [reviewRound, landCheck, reviewPack]) {
    assert.equal(res.kind, "path");
    assert.equal(res.path, expected);
    assert.equal(res.derived, true);
    assert.equal(res.warning, undefined);
  }
  assert.notEqual(expected, join(cfg, "state.db"));
});

void test("T2: AGENT_ORCHESTRATION_ASSETS derives <dirname(assets)>/lineage.db away from host HOME", () => {
  const { home } = makeHome("t2-home");
  const isolated = join(ROOT, "t2-profile");
  mkdirSync(isolated, { recursive: true });
  const assets = join(isolated, "assets.yaml");
  const res = resolveLineageStorePath({
    env: { HOME: home, AGENT_ORCHESTRATION_ASSETS: assets },
    cwd: isolated,
  });
  assert.deepEqual(res, { kind: "path", path: join(isolated, "lineage.db"), derived: true });
});

void test("T3: explicit off switches disable lineage quietly without touching files", () => {
  const { home, cfg } = makeHome("t3-home");
  const ledgerPath = join(cfg, "ledger.jsonl");
  const cases: readonly [Record<string, string | undefined>, "python-engine" | "no-state-store"][] =
    [
      [{ HOME: home, AO_ENGINE: "python" }, "python-engine"],
      [{ HOME: home, AO_LINEAGE: "off" }, "no-state-store"],
      [{ HOME: home, AO_LINEAGE: "OFF" }, "no-state-store"],
      [{ HOME: home, AO_LINEAGE: "none" }, "no-state-store"],
      [{ HOME: home, AO_LINEAGE: "0" }, "no-state-store"],
      [{ HOME: home, AO_DAEMON_STATE_STORE: "" }, "no-state-store"],
      [{ HOME: home, AO_DAEMON_STATE_STORE: "off" }, "no-state-store"],
      [{ HOME: home, AO_DAEMON_STATE_STORE: "NONE" }, "no-state-store"],
    ];
  for (const [env, reason] of cases) {
    const res = resolveLineageStorePath({ env, cwd: home, ledgerPath });
    assert.deepEqual(res, { kind: "off", reason, explicit: true }, JSON.stringify(env));
  }
  // Priority 8: empty env without HOME, storeRoot, ledgerPath, or assetsPath is off (non-explicit).
  assert.deepEqual(resolveLineageStorePath({ env: {}, cwd: home }), {
    kind: "off",
    reason: "no-state-store",
    explicit: false,
  });
});

void test("T4: --ledger derives lineage.db for ledger.jsonl and <basename>.lineage.db for other names", () => {
  const { home } = makeHome("t4-home");
  const dir = join(ROOT, "t4-ledgers");
  mkdirSync(dir, { recursive: true });
  const main = resolveLineageStorePath({
    env: { HOME: home },
    cwd: dir,
    ledgerPath: join(dir, "ledger.jsonl"),
  });
  const alt = resolveLineageStorePath({
    env: { HOME: home },
    cwd: dir,
    ledgerPath: join(dir, "alt.jsonl"),
  });
  assert.deepEqual(main, { kind: "path", path: join(dir, "lineage.db"), derived: true });
  assert.deepEqual(alt, { kind: "path", path: join(dir, "alt.jsonl.lineage.db"), derived: true });
});

void test("T5: anti-leak guard overrides host AO_DAEMON_STATE_STORE for --ledger, --assets, and AGENT_ORCHESTRATION_ASSETS", () => {
  const { home, cfg } = makeHome("t5-home");
  const homeLink = join(ROOT, "t5-home-link");
  symlinkSync(home, homeLink);
  const hostStore = join(cfg, "lineage.db");
  const storeLink = join(ROOT, "t5-store-link.db");
  symlinkSync(hostStore, storeLink);
  const isolated = join(ROOT, "t5-isolated");
  mkdirSync(isolated, { recursive: true });
  const hostSpellings = [
    hostStore,
    "~/.config/agent-orchestration/lineage.db",
    join(homeLink, ".config", "agent-orchestration", "lineage.db"),
    storeLink,
  ];
  for (const aoStore of hostSpellings) {
    const byLedger = resolveLineageStorePath({
      env: { HOME: homeLink, AO_DAEMON_STATE_STORE: aoStore },
      cwd: isolated,
      ledgerPath: join(isolated, "ledger.jsonl"),
    });
    const byAssets = resolveLineageStorePath({
      env: { HOME: homeLink, AO_DAEMON_STATE_STORE: aoStore },
      cwd: isolated,
      assetsPath: join(isolated, "assets.yaml"),
    });
    const byEnvAssets = resolveLineageStorePath({
      env: {
        HOME: homeLink,
        AO_DAEMON_STATE_STORE: aoStore,
        AGENT_ORCHESTRATION_ASSETS: join(isolated, "assets.yaml"),
      },
      cwd: isolated,
    });
    for (const [label, res] of [
      ["--ledger", byLedger],
      ["--assets", byAssets],
      ["AGENT_ORCHESTRATION_ASSETS", byEnvAssets],
    ] as const) {
      assert.equal(res.kind, "path", `${label} ${aoStore}`);
      assert.equal(res.path, join(isolated, "lineage.db"), `${label} ${aoStore}`);
      assert.equal(res.derived, true, `${label} ${aoStore}`);
      assert.ok(
        res.warning !== undefined && res.warning.includes("action:"),
        `${label} ${aoStore}`,
      );
    }
  }
  // An explicit AO_DAEMON_STATE_STORE outside hostDir is respected 100%.
  const explicit = join(ROOT, "t5-explicit.sqlite");
  const kept = resolveLineageStorePath({
    env: { HOME: home, AO_DAEMON_STATE_STORE: explicit },
    cwd: isolated,
    ledgerPath: join(isolated, "ledger.jsonl"),
  });
  assert.deepEqual(kept, { kind: "path", path: explicit, derived: false });
});

void test("T6: world-writable derived directory is refused with fixed cause and action", () => {
  const { home } = makeHome("t6-home");
  const shared = join(ROOT, "t6-world-writable");
  mkdirSync(shared, { recursive: true });
  chmodSync(shared, 0o777);
  try {
    const res = resolveLineageStorePath({
      env: { HOME: home },
      cwd: shared,
      ledgerPath: join(shared, "suelto.jsonl"),
    });
    assert.equal(res.kind, "unsafe-dir");
    assert.equal(res.cause, "derived state store directory is not private");
    assert.equal(
      res.action,
      "place --ledger inside a private 0700 directory or set AO_DAEMON_STATE_STORE to a private path",
    );
  } finally {
    chmodSync(shared, 0o700);
  }
});

void test("T15: AO_DAEMON_STATE_STORE pointing to host state.db silently yields to lineage.db", () => {
  const { home, cfg } = makeHome("t15-home");
  for (const aoStore of [join(cfg, "state.db"), "~/.config/agent-orchestration/state.db"]) {
    const res = resolveLineageStorePath({
      env: { HOME: home, AO_DAEMON_STATE_STORE: aoStore },
      cwd: home,
    });
    assert.deepEqual(res, { kind: "path", path: join(cfg, "lineage.db"), derived: true });
  }
});

void test("T18: explicit storeRoot derives <storeRoot>/lineage.db and enforces privacy guards", () => {
  const { home } = makeHome("t18-home");
  const sharded = join(ROOT, "t18-sharded");
  mkdirSync(sharded, { recursive: true });
  const ok = resolveLineageStorePath({ env: { HOME: home }, cwd: home, storeRoot: sharded });
  assert.deepEqual(ok, { kind: "path", path: join(sharded, "lineage.db"), derived: true });
  const shared = join(ROOT, "t18-world");
  mkdirSync(shared, { recursive: true });
  chmodSync(shared, 0o777);
  try {
    const bad = resolveLineageStorePath({ env: { HOME: home }, cwd: home, storeRoot: shared });
    assert.equal(bad.kind, "unsafe-dir");
  } finally {
    chmodSync(shared, 0o700);
  }
  // canonicalPath only expands ~ when HOME is absolute.
  assert.equal(canonicalPath("~/x", sharded, "relative-home"), join(sharded, "~", "x"));
});
