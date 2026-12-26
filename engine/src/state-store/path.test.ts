// S1 default lineage.db path resolution tests (T1, T2, T3, T4, T5, T6, T15, T18).
import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir, userInfo } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { canonicalPath, resolveLineageStorePath } from "./entry.ts";
import { openOrCreateLineageStore } from "./open-default.ts";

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

void test("F1 (path): ENOTDIR, EACCES, and ENAMETOOLONG return typed results without raw fs throws", () => {
  const { home } = makeHome("f1-home");
  const base = join(ROOT, "f1-cases");
  mkdirSync(base, { recursive: true });
  const regularFile = join(base, "not-a-dir");
  writeFileSync(regularFile, "x");
  const denied = join(base, "denied");
  mkdirSync(denied, { mode: 0o700 });
  const longName = "a".repeat(300);

  // ENOTDIR: derived ledger under a regular file -> unsafe-dir (never throws, no abs path in cause/action).
  const enotdir = resolveLineageStorePath({
    env: { HOME: home },
    cwd: base,
    ledgerPath: join(regularFile, "ledger.jsonl"),
  });
  assert.equal(enotdir.kind, "unsafe-dir");
  assert.equal(enotdir.cause.includes(regularFile), false);
  assert.equal(enotdir.action.includes(regularFile), false);

  // ENOTDIR on AO_DAEMON_STATE_STORE does not throw either.
  const enotdirAo = resolveLineageStorePath({
    env: { HOME: home, AO_DAEMON_STATE_STORE: join(regularFile, "x.db") },
    cwd: base,
  });
  assert.equal(enotdirAo.kind, "unsafe-dir");

  // ENAMETOOLONG on --ledger component -> unsafe-dir (never throws).
  const tooLong = resolveLineageStorePath({
    env: { HOME: home },
    cwd: base,
    ledgerPath: join(base, longName, "ledger.jsonl"),
  });
  assert.equal(tooLong.kind, "unsafe-dir");
  assert.equal(tooLong.cause.includes(base), false);

  // EACCES on denied directory -> never throws for --ledger, --assets, or AO_DAEMON_STATE_STORE.
  chmodSync(denied, 0o000);
  try {
    const accLedger = resolveLineageStorePath({
      env: { HOME: home },
      cwd: base,
      ledgerPath: join(denied, "sub", "ledger.jsonl"),
    });
    assert.equal(accLedger.kind, "unsafe-dir");
    const accAo = resolveLineageStorePath({
      env: { HOME: home, AO_DAEMON_STATE_STORE: join(denied, "sub", "x.db") },
      cwd: base,
    });
    assert.equal(accAo.kind, "unsafe-dir");
  } finally {
    chmodSync(denied, 0o700);
  }
});

void test("T5b / F2 (security): anti-leak compares os.userInfo().homedir + injectable osHomedir edge cases", () => {
  const realHome = userInfo().homedir;
  const realCfg = join(realHome, ".config", "agent-orchestration");
  const { home: fakeHome, cfg: fakeCfg } = makeHome("f2-fake-home");
  const { home: synthOsHome, cfg: synthOsCfg } = makeHome("f2-synth-os");
  const isolated = join(ROOT, "f2-iso");
  mkdirSync(isolated, { recursive: true });
  const shared = join(ROOT, "f2-shared.db");

  // (a1) Real os.userInfo().homedir (read-only): fake HOME inheriting host lineage.db or state.db.
  const noLedger = resolveLineageStorePath({
    env: { HOME: fakeHome, AO_DAEMON_STATE_STORE: join(realCfg, "lineage.db") },
    cwd: fakeHome,
  });
  assert.equal(noLedger.kind, "path");
  assert.equal(noLedger.path, join(fakeCfg, "lineage.db"));
  assert.equal(noLedger.derived, true);
  assert.ok(noLedger.warning !== undefined && noLedger.warning.includes("action:"));

  const realState = resolveLineageStorePath({
    env: { HOME: fakeHome, AO_DAEMON_STATE_STORE: join(realCfg, "state.db") },
    cwd: fakeHome,
  });
  assert.deepEqual(realState, { kind: "path", path: join(fakeCfg, "lineage.db"), derived: true });

  // (a2) Injectable osHomedir with nested subpath & symlinked osHome + empty HOME -> off.
  const osLink = join(ROOT, "f2-os-link");
  symlinkSync(synthOsHome, osLink);
  const subLeak = resolveLineageStorePath({
    env: {
      HOME: fakeHome,
      AO_DAEMON_STATE_STORE: join(osLink, ".config", "agent-orchestration", "sub", "x.db"),
    },
    cwd: isolated,
    ledgerPath: join(isolated, "ledger.jsonl"),
    osHomedir: () => synthOsHome,
  });
  assert.equal(subLeak.kind, "path");
  assert.equal(subLeak.path, join(isolated, "lineage.db"));
  assert.equal(subLeak.derived, true);
  assert.ok(subLeak.warning !== undefined && subLeak.warning.includes("action:"));

  const noHome = resolveLineageStorePath({
    env: { AO_DAEMON_STATE_STORE: join(synthOsCfg, "lineage.db") },
    cwd: isolated,
    osHomedir: () => synthOsHome,
  });
  assert.deepEqual(noHome, { kind: "off", reason: "no-state-store", explicit: false });

  // (b) Throwing, empty, "/", relative, or nonexistent osHomedir never throws or causes false positives.
  const badOsHomes: (() => string | undefined)[] = [
    () => {
      throw new Error("ERR_SYSTEM_ERROR: no passwd entry");
    },
    () => "",
    () => "/",
    () => "relative/home",
    () => "/nonexistent-ao-test-home-42",
  ];
  for (const osHomedir of badOsHomes) {
    const kept = resolveLineageStorePath({
      env: { HOME: fakeHome, AO_DAEMON_STATE_STORE: shared },
      cwd: fakeHome,
      osHomedir,
    });
    assert.deepEqual(kept, { kind: "path", path: shared, derived: false });
    const envGuard = resolveLineageStorePath({
      env: { HOME: fakeHome, AO_DAEMON_STATE_STORE: join(fakeCfg, "lineage.db") },
      cwd: isolated,
      ledgerPath: join(isolated, "ledger.jsonl"),
      osHomedir,
    });
    assert.equal(envGuard.kind, "path");
    assert.equal(envGuard.path, join(isolated, "lineage.db"));
    assert.equal(envGuard.derived, true);
    assert.ok(envGuard.warning !== undefined && envGuard.warning.includes("action:"));
  }

  // (c) Deliberate profile HOME respects its own store and shared external store, isolates osHome store.
  const { home: profileHome, cfg: profileCfg } = makeHome("f2-profile");
  assert.deepEqual(
    resolveLineageStorePath({
      env: { HOME: profileHome, AO_DAEMON_STATE_STORE: join(profileCfg, "lineage.db") },
      cwd: profileHome,
      osHomedir: () => synthOsHome,
    }),
    { kind: "path", path: join(profileCfg, "lineage.db"), derived: false },
  );
  assert.deepEqual(
    resolveLineageStorePath({
      env: { HOME: profileHome, AO_DAEMON_STATE_STORE: shared },
      cwd: profileHome,
      osHomedir: () => synthOsHome,
    }),
    { kind: "path", path: shared, derived: false },
  );
  const profileIso = resolveLineageStorePath({
    env: { HOME: profileHome, AO_DAEMON_STATE_STORE: join(synthOsCfg, "lineage.db") },
    cwd: profileHome,
    osHomedir: () => synthOsHome,
  });
  assert.equal(profileIso.kind, "path");
  assert.equal(profileIso.path, join(profileCfg, "lineage.db"));
  assert.equal(profileIso.derived, true);
  assert.ok(profileIso.warning !== undefined && profileIso.warning.includes("action:"));
});

void test("F6 (security): canonicalPath resolves symlinks before applying '..' segments", () => {
  const { home, cfg } = makeHome("f6-home");
  const iso = join(ROOT, "f6-iso");
  const isoSub = join(iso, "sub");
  mkdirSync(isoSub, { recursive: true });
  symlinkSync(isoSub, join(cfg, "link"));

  const traversal = `${cfg}/link/../ledger.jsonl`;
  assert.equal(canonicalPath(traversal, home, home), join(iso, "ledger.jsonl"));

  const res = resolveLineageStorePath({
    env: { HOME: home },
    cwd: home,
    ledgerPath: traversal,
  });
  assert.deepEqual(res, { kind: "path", path: join(iso, "lineage.db"), derived: true });
});

void test("F7: state.db anti-collision canonicalises both sides when host state.db is a symlink", () => {
  const { home, cfg } = makeHome("f7-home");
  const realTarget = join(ROOT, "f7-daemon-state.db");
  writeFileSync(realTarget, "daemon\n");
  const linkedState = join(cfg, "state.db");
  symlinkSync(realTarget, linkedState);

  const def = resolveLineageStorePath({
    env: { HOME: home, AO_DAEMON_STATE_STORE: linkedState },
    cwd: home,
  });
  assert.deepEqual(def, { kind: "path", path: join(cfg, "lineage.db"), derived: true });

  const iso = join(ROOT, "f7-iso");
  mkdirSync(iso, { recursive: true });
  const isolated = resolveLineageStorePath({
    env: { HOME: home, AO_DAEMON_STATE_STORE: linkedState },
    cwd: iso,
    ledgerPath: join(iso, "ledger.jsonl"),
  });
  assert.deepEqual(isolated, { kind: "path", path: join(iso, "lineage.db"), derived: true });
});

void test("R2-F1: symlinked assets.yaml (stow/home-manager) derives lineage.db from assets directory, not target", () => {
  const { home, cfg } = makeHome("r2-f1-home");
  const dotfiles = join(ROOT, "r2-f1-dotfiles", "ao");
  mkdirSync(dotfiles, { recursive: true });
  const targetAssets = join(dotfiles, "assets.yaml");
  writeFileSync(targetAssets, "preferences: {}\n");
  const linkedAssets = join(cfg, "assets.yaml");
  symlinkSync(targetAssets, linkedAssets);

  const expected = join(cfg, "lineage.db");
  const byLedger = resolveLineageStorePath({
    env: { HOME: home },
    cwd: home,
    ledgerPath: join(cfg, "ledger.jsonl"),
  });
  const byDefault = resolveLineageStorePath({ env: { HOME: home }, cwd: home });
  const byFlag = resolveLineageStorePath({
    env: { HOME: home },
    cwd: home,
    assetsPath: linkedAssets,
  });
  const byEnv = resolveLineageStorePath({
    env: { HOME: home, AGENT_ORCHESTRATION_ASSETS: linkedAssets },
    cwd: home,
  });
  for (const res of [byLedger, byDefault, byFlag, byEnv]) {
    assert.deepEqual(res, { kind: "path", path: expected, derived: true });
  }

  // Non-isolated host with AO_DAEMON_STATE_STORE=<cfg>/lineage.db does not fire a false leak notice.
  const noFalseLeak = resolveLineageStorePath({
    env: { HOME: home, AO_DAEMON_STATE_STORE: expected },
    cwd: home,
  });
  assert.deepEqual(noFalseLeak, { kind: "path", path: expected, derived: false });

  // Target inside a world-writable/foreign dir (home-manager /nix/store analog) still derives private cfg dir.
  const { home: hmHome, cfg: hmCfg } = makeHome("r2-f1-hm");
  const sharedStore = join(ROOT, "r2-f1-shared-store");
  mkdirSync(sharedStore, { recursive: true });
  writeFileSync(join(sharedStore, "assets.yaml"), "preferences: {}\n");
  chmodSync(sharedStore, 0o777);
  symlinkSync(join(sharedStore, "assets.yaml"), join(hmCfg, "assets.yaml"));
  try {
    const hmRes = resolveLineageStorePath({ env: { HOME: hmHome }, cwd: hmHome });
    assert.deepEqual(hmRes, { kind: "path", path: join(hmCfg, "lineage.db"), derived: true });
  } finally {
    chmodSync(sharedStore, 0o700);
  }
});

void test("directory inputs accept trailing slashes and the root while filenames remain strict", () => {
  const { home } = makeHome("directory-inputs");
  const env = { HOME: home };
  for (const storeRoot of [home + "/", ".", home + "/."]) {
    assert.deepEqual(resolveLineageStorePath({ env, cwd: home, storeRoot }), {
      kind: "path",
      path: join(home, "lineage.db"),
      derived: true,
    });
  }
  const root = resolveLineageStorePath({ env, assetsPath: "/assets.yaml" });
  assert.ok(root.kind === "path" || root.kind === "unsafe-dir");
  assert.equal(root.path, "/lineage.db");
  assert.throws(() => resolveLineageStorePath({ env, stateDb: home + "/" }));
});
void test("unrelated inaccessible passwd home does not block an isolated ledger", () => {
  const { home } = makeHome("isolated-ledger");
  const denied = join(ROOT, "denied-passwd");
  mkdirSync(denied, { mode: 0 });
  try {
    const ledgerPath = join(home, "ledger.jsonl");
    writeFileSync(ledgerPath, "");
    for (const osHome of [denied, join(denied, "nested"), ledgerPath]) {
      assert.deepEqual(
        resolveLineageStorePath({ env: { HOME: home }, ledgerPath, osHomedir: () => osHome }),
        { kind: "path", path: join(home, "lineage.db"), derived: true },
      );
      const explicit = join(home, "explicit.db");
      assert.deepEqual(
        resolveLineageStorePath({
          env: { HOME: home, AO_DAEMON_STATE_STORE: explicit },
          ledgerPath,
          osHomedir: () => osHome,
        }),
        { kind: "path", path: explicit, derived: false },
      );
    }
  } finally {
    chmodSync(denied, 0o700);
  }
});

void test("an inaccessible passwd config only blocks stores that use it", () => {
  const { home } = makeHome("isolated-config");
  const { home: osHome, cfg } = makeHome("passwd-config");
  const explicit = join(home, "explicit.db");
  const resolve = (store: string) =>
    resolveLineageStorePath({
      env: { HOME: home, AO_DAEMON_STATE_STORE: store },
      ledgerPath: join(home, "ledger.jsonl"),
      osHomedir: () => osHome,
    });
  chmodSync(osHome, 0o755);
  chmodSync(join(osHome, ".config"), 0o755);
  chmodSync(cfg, 0);
  try {
    assert.deepEqual(resolve(explicit), { kind: "path", path: explicit, derived: false });
    assert.equal(resolve(join(cfg, "explicit.db")).kind, "unsafe-dir");
  } finally {
    chmodSync(cfg, 0o700);
  }
});

function openFixture(path: string) {
  const result = openOrCreateLineageStore(path);
  assert.equal(result.kind, "ok", path);
  result.store.close();
  return statSync(path);
}

void test(
  "C6: compare profile aliases with actual SQLite creation on 400 seeded paths",
  { timeout: 30000 },
  () => {
    let seed = 617;
    const pick = (n: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return Math.floor((seed * n) / 4294967296);
    };
    let hits = 0;
    for (let i = 0; i < 400; i++) {
      const iso = makeHome("iso-" + i),
        host = makeHome("host-" + i);
      const cfg = pick(2) ? iso.cfg : host.cfg;
      const state = join(cfg, "state.db"),
        home = iso.home;
      const parent = home + "/missing" + "/inner".repeat(pick(3));
      const explicit = parent + "/explicit.db";
      symlinkSync(parent, cfg + "/dirlink");
      symlinkSync(home, home + "/sym_iso");
      const paths = [
        explicit,
        parent + "/../" + parent.split("/").at(-1) + "/explicit.db",
        home + "/missing/../sym_iso" + explicit.slice(home.length),
        "dirlink/./explicit.db",
        home + "/missing/../missing/../../iso-" + i + explicit.slice(home.length),
        home + "/other/../" + explicit.slice(home.length + 1),
        "dirlink/unrelated.db",
        explicit + "/",
        "dirlink/../missing/explicit.db",
        home + "/missing/../missing/explicit.db",
      ];
      const target = paths[pick(paths.length)] as string;
      const hops = 1 + pick(20);
      let cur = state;
      for (let j = 1; j < hops; j++) {
        const next = "link-" + j;
        symlinkSync(pick(2) ? cfg + "/" + next : "../agent-orchestration/" + next, cur);
        cur = cfg + "/" + next;
      }
      symlinkSync(target, cur);
      const result = resolveLineageStorePath({
        env: { HOME: home, AO_DAEMON_STATE_STORE: explicit },
        ledgerPath: home + "/ledger.jsonl",
        osHomedir: () => host.home,
      });
      assert.equal(existsSync(parent), false);
      assert.equal(result.kind, "path");
      const actual = openFixture(result.path);
      const db = result.derived ? openFixture(explicit) : actual;
      let alias;
      try {
        alias = statSync(state);
      } catch (e) {
        assert.ok(["ENOENT", "ENOTDIR"].includes(String((e as NodeJS.ErrnoException).code)));
      }
      const collision = alias !== undefined && alias.dev === db.dev && alias.ino === db.ino;
      if (collision) hits++;
      assert.equal(
        result.path,
        collision ? home + "/lineage.db" : explicit,
        JSON.stringify({ i, hops, target }),
      );
      assert.equal(result.derived, collision);
    }
    assert.ok(hits > 0 && hits < 400);
  },
);

void test(
  "C5/C6: active paths fail closed while unreachable profiles stay optional",
  { timeout: 15000 },
  () => {
    const { home } = makeHome("reach"),
      { home: host, cfg } = makeHome("probe");
    const explicit = home + "/explicit.db",
      state = cfg + "/state.db",
      locked = home + "/locked";
    const resolve = (ao: string) =>
      resolveLineageStorePath({
        env: { HOME: home, AO_DAEMON_STATE_STORE: ao },
        ledgerPath: home + "/ledger.jsonl",
        osHomedir: () => host,
      });
    mkdirSync(locked, { mode: 0 });
    writeFileSync(home + "/reg", "");
    symlinkSync("absent", home + "/dangling");
    try {
      assert.throws(() => resolveLineageStorePath({ storeRoot: home + "/dangling/" }), {
        code: "ENOENT",
      });
      if (process.getuid?.() !== 0)
        assert.equal(resolve(locked + "/../explicit.db").kind, "unsafe-dir");
      for (const target of [
        "state.db",
        explicit + "/",
        home + "/absent/.",
        home + "/absent/..",
        home + "/missing/../explicit.db",
        home + "/other/../missing/explicit.db",
        locked + "/explicit.db",
        locked + "/../explicit.db",
        home + "/reg/explicit.db",
        "x".repeat(256),
      ]) {
        if (process.getuid?.() === 0 && target.startsWith(locked)) continue;
        symlinkSync(target, state);
        assert.deepEqual(resolve(explicit), { kind: "path", path: explicit, derived: false });
        openFixture(explicit);
        assert.throws(() => statSync(state));
        rmSync(state);
        rmSync(explicit);
      }
    } finally {
      chmodSync(locked, 0o700);
    }
    let current = state;
    for (let i = 0; i < 41; i++) {
      const next = i === 40 ? explicit : cfg + "/hop" + i;
      symlinkSync(next, current);
      current = next;
    }
    assert.throws(() => resolve(state), { code: "ELOOP" });
    assert.equal(resolve(explicit).kind, "path");
    rmSync(state);
    symlinkSync(cfg + "/step", home + "/first");
    symlinkSync(state, cfg + "/step");
    const first = resolve(home + "/first");
    assert.equal(first.kind, "path");
    assert.equal(first.path, home + "/lineage.db");
    symlinkSync(home, host + "/var");
    const sub = resolve(host + "/var/newsub/explicit.db");
    assert.equal(sub.kind, "path");
    assert.equal(sub.path, home + "/newsub/explicit.db");
    rmSync(cfg, { recursive: true });
    symlinkSync(home + "/newdir", cfg);
    const leak = resolve(home + "/newdir/explicit.db");
    assert.equal(leak.kind, "path");
    assert.ok(leak.warning);
    assert.equal(leak.path, home + "/lineage.db");
  },
);

void test(
  "C6: unused profile and derivation inputs cannot veto an explicit store",
  { timeout: 15000 },
  () => {
    if (process.getuid?.() === 0) return;
    const denied = join(ROOT, "locked-inputs");
    mkdirSync(denied, { mode: 0 });
    try {
      for (const layout of ["isolated", "same", "nested"]) {
        for (const kind of ["denied", "file", "loop", "two", "slash", "missing", "foreign"]) {
          for (const depth of [".config", ".config/agent-orchestration"]) {
            const host = mkdtempSync(join(ROOT, "profile-"));
            const home = layout === "same" ? host : mkdtempSync(join(ROOT, "private-"));
            const explicit = (layout === "nested" ? host + "/work-iso" : home) + "/explicit.db";
            const dir = host + "/" + depth;
            if (depth !== ".config") mkdirSync(host + "/.config");
            if (kind === "denied") mkdirSync(dir, { mode: 0 });
            if (kind === "file") writeFileSync(dir, "");
            if (kind === "loop") symlinkSync(dir, dir);
            if (kind === "two") {
              symlinkSync("next", dir);
              symlinkSync("missing", join(dir, "..", "next"));
            }
            if (kind === "slash") symlinkSync("missing/", dir);
            if (kind === "foreign") symlinkSync("/root", dir);
            try {
              for (const key of [
                "ledgerPath",
                "storeRoot",
                "assetsPath",
                "AGENT_ORCHESTRATION_ASSETS",
              ]) {
                const unused = denied + "/inner/file";
                const input = key === "AGENT_ORCHESTRATION_ASSETS" ? {} : { [key]: unused };
                const env = {
                  HOME: kind === "denied" && layout === "isolated" ? denied : home,
                  AGENT_ORCHESTRATION_ASSETS: unused,
                };
                const opts = { ...input, osHomedir: () => host };
                assert.deepEqual(
                  resolveLineageStorePath({
                    ...opts,
                    env: { ...env, AO_DAEMON_STATE_STORE: explicit },
                  }),
                  { kind: "path", path: explicit, derived: false },
                );
                assert.equal(resolveLineageStorePath({ ...opts, env }).kind, "unsafe-dir");
              }
            } finally {
              if (kind === "denied") chmodSync(dir, 0o700);
            }
          }
        }
      }
    } finally {
      chmodSync(denied, 0o700);
    }
  },
);
