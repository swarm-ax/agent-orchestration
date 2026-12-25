import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  cachePathForArchive,
  ledgerCacheDir,
  loadArchiveReduced,
  loadArchiveSummary,
  persistArchiveSummaries,
  persistReducedWrites,
  type LedgerSummarySpec,
  type ReducedArchiveSpec,
} from "./ledger-cache.ts";

const TWO_SECONDS_NS = 2_000_000_000n;
const SPEC: ReducedArchiveSpec<{ count: number; items: string[] }> = {
  id: "test-reducer",
  version: 1,
  reduce: (fd) => {
    const text = readFileSync(fd, "utf8");
    const items = text
      .split("\n")
      .filter((line) => line.length > 0)
      .map((line) => String((JSON.parse(line) as { k: string }).k));
    return { count: items.length, items };
  },
  parse: (value) => {
    if (typeof value !== "object" || value === null || Array.isArray(value)) return undefined;
    const raw = value as Record<string, unknown>;
    if (typeof raw.count !== "number" || !Number.isSafeInteger(raw.count) || raw.count < 0)
      return undefined;
    if (!Array.isArray(raw.items) || !raw.items.every((x) => typeof x === "string"))
      return undefined;
    return { count: raw.count, items: raw.items };
  },
};

function withSandbox(
  run: (root: string, ledgerDir: string, env: Record<string, string>) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-reduced-"));
  const home = join(root, "home");
  const cache = join(root, "xdg-cache");
  const ledgerDir = join(root, "ledger");
  mkdirSync(home, { recursive: true });
  mkdirSync(ledgerDir, { recursive: true });
  try {
    run(root, ledgerDir, { HOME: home, XDG_CACHE_HOME: cache });
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const settledClock = (path: string): (() => bigint) => {
  const st = statSync(path, { bigint: true });
  const newest = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
  return () => newest + TWO_SECONDS_NS + 1n;
};

void test("reduced cache hits when settled and does not collide with strict summary cache", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","k":"a"}\n{"event":"usage","k":"b"}\n');
    const nowNs = settledClock(archive);
    const strictSpec: LedgerSummarySpec = {
      strict: true,
      keptEvents: ["select"],
      unrankedEvents: [],
    };
    const strictCold = loadArchiveSummary(archive, strictSpec, env, { nowNs });
    assert.ok(strictCold.pending !== undefined);
    assert.equal(persistArchiveSummaries([strictCold.pending], env, { nowNs }), 1);
    const strictPath = cachePathForArchive(archive, env);
    assert.ok(strictPath !== undefined && existsSync(strictPath));
    const strictBefore = readFileSync(strictPath, "utf8");

    const cold = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.equal(cold.hit, false);
    assert.deepEqual(cold.value, { count: 2, items: ["a", "b"] });
    assert.ok(cold.pending !== undefined);
    assert.equal(persistReducedWrites([cold.pending], env, { nowNs }), 1);

    assert.equal(readFileSync(strictPath, "utf8"), strictBefore);
    const warm = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.equal(warm.hit, true);
    assert.deepEqual(warm.value, { count: 2, items: ["a", "b"] });
  });
});

void test("reduced cache enforces racy-stat guard and stat stability afterRead", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"k":"a"}\n');
    const st = statSync(archive, { bigint: true });
    const newest = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;

    const racy = loadArchiveReduced(archive, SPEC, env, {
      nowNs: () => newest + TWO_SECONDS_NS,
    });
    assert.equal(racy.hit, false);
    assert.equal(racy.pending, undefined);

    const moved = loadArchiveReduced(archive, SPEC, env, {
      nowNs: () => newest + TWO_SECONDS_NS + 1n,
      afterRead: () => {
        const next = new Date(Date.now() + 10_000);
        utimesSync(archive, next, next);
      },
    });
    assert.equal(moved.hit, false);
    assert.equal(moved.pending, undefined);

    const nowNs = settledClock(archive);
    const settled = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.ok(settled.pending !== undefined);
    assert.equal(persistReducedWrites([settled.pending], env, { nowNs: () => newest }), 0);
    assert.equal(persistReducedWrites([settled.pending], env, { nowNs }), 1);
    assert.equal(
      loadArchiveReduced(archive, SPEC, env, { nowNs: () => newest + TWO_SECONDS_NS }).hit,
      false,
    );
  });
});

void test("reduced cache handles corrupt, symlink, disabled, and unwritable cache safely", () => {
  withSandbox((root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"k":"x"}\n');
    const nowNs = settledClock(archive);

    const disabledEnv = { ...env, AO_LEDGER_CACHE: "0" };
    const off = loadArchiveReduced(archive, SPEC, disabledEnv, { nowNs });
    assert.equal(off.hit, false);
    assert.equal(off.pending, undefined);

    const cold = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.ok(cold.pending !== undefined);
    assert.equal(persistReducedWrites([cold.pending], env, { nowNs }), 1);
    const dir = ledgerCacheDir(env);
    assert.ok(dir !== undefined);
    const names = readdirSync(dir);
    assert.equal(names.length, 1);
    const cacheFile = join(dir, names[0] ?? "");

    writeFileSync(cacheFile, "{not json");
    const afterCorrupt = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.equal(afterCorrupt.hit, false);
    assert.deepEqual(afterCorrupt.value, { count: 1, items: ["x"] });

    writeFileSync(cacheFile, JSON.stringify({ data: { count: "bad", items: [] } }));
    const afterBadSchema = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.equal(afterBadSchema.hit, false);
    assert.deepEqual(afterBadSchema.value, { count: 1, items: ["x"] });

    rmSync(cacheFile);
    const target = join(root, "outside.json");
    writeFileSync(target, "{}");
    symlinkSync(target, cacheFile);
    const afterLink = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.equal(afterLink.hit, false);
    assert.deepEqual(afterLink.value, { count: 1, items: ["x"] });

    const roDir = join(root, "ro");
    mkdirSync(roDir, { mode: 0o555 });
    try {
      const roEnv = { HOME: root, XDG_CACHE_HOME: roDir };
      const roCold = loadArchiveReduced(archive, SPEC, roEnv, { nowNs });
      assert.equal(roCold.hit, false);
      assert.deepEqual(roCold.value, { count: 1, items: ["x"] });
      assert.equal(
        persistReducedWrites(roCold.pending ? [roCold.pending] : [], roEnv, { nowNs }),
        0,
      );
    } finally {
      chmodSync(roDir, 0o755);
    }
  });
});

void test("reduced cache respects canPersist and version invalidation", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"k":"a"}\n');
    const nowNs = settledClock(archive);
    const uncached = loadArchiveReduced(archive, { ...SPEC, canPersist: () => false }, env, {
      nowNs,
    });
    assert.equal(uncached.pending, undefined);
    const v1 = loadArchiveReduced(archive, SPEC, env, { nowNs });
    assert.ok(v1.pending !== undefined);
    assert.equal(persistReducedWrites([v1.pending], env, { nowNs }), 1);
    const v2 = loadArchiveReduced(archive, { ...SPEC, version: 2 }, env, { nowNs });
    assert.equal(v2.hit, false);
    assert.deepEqual(v2.value, { count: 1, items: ["a"] });
  });
});
