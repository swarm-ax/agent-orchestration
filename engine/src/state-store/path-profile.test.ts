// Compare read-only profile predictions with the result of actual SQLite creation.
import assert from "node:assert/strict";
import {
  chmodSync,
  statSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { resolveLineageStorePath } from "./entry.ts";
import { openOrCreateLineageStore } from "./open-default.ts";

const ROOT = realpathSync(mkdtempSync(join(tmpdir(), "ao-s1-path-")));
after(() => rmSync(ROOT, { recursive: true, force: true }));

function makeHome(name: string): { home: string; cfg: string } {
  const home = join(ROOT, name);
  const cfg = join(home, ".config", "agent-orchestration");
  mkdirSync(cfg, { recursive: true });
  return { home, cfg };
}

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
      assert.equal(statSync(parent, { throwIfNoEntry: false }), undefined);
      assert.equal(result.kind, "path");
      const actual = openFixture(result.path);
      const db = result.derived ? openFixture(explicit) : actual;
      let alias;
      try {
        alias = statSync(state);
      } catch (e) {
        assert.ok(["ENOENT", "ENOTDIR"].includes(String((e as NodeJS.ErrnoException).code)));
      }
      const collision: boolean =
        alias !== undefined && alias.dev === db.dev && alias.ino === db.ino;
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
    assert.notEqual(leak.warning, undefined);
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
