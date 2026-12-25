import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import {
  cachePathForArchive,
  loadArchiveSummaries,
  loadArchiveSummary,
  persistArchiveSummaries,
  summaryVersion,
  type LedgerSummarySpec,
} from "./ledger-cache.ts";

const SPEC: LedgerSummarySpec = {
  strict: true,
  keptEvents: ["select", "review-round", "complete", "capacity"],
  unrankedEvents: ["filing", "report"],
};

const TWO_SECONDS_NS = 2_000_000_000n;

function withSandbox(
  run: (root: string, ledgerDir: string, env: Record<string, string>) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-cache-guard-"));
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

const newestNs = (path: string): bigint => {
  const st = statSync(path, { bigint: true });
  return st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
};

void test("racy-stat guard refuses to save entries within 2 s of now", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"p1"}\n');
    const newest = newestNs(archive);

    const fresh = loadArchiveSummary(archive, SPEC, env, { nowNs: () => newest });
    assert.equal(fresh.hit, false);
    assert.equal(fresh.pending, undefined);

    const withinWindow = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => newest + TWO_SECONDS_NS - 1n,
    });
    assert.equal(withinWindow.pending, undefined);

    const exactBoundary = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => newest + TWO_SECONDS_NS,
    });
    assert.equal(exactBoundary.pending, undefined);

    const futureStat = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => newest - 500_000_000n,
    });
    assert.equal(futureStat.pending, undefined);

    const settled = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => newest + TWO_SECONDS_NS + 1n,
    });
    assert.ok(settled.pending !== undefined);
    assert.equal(persistArchiveSummaries([settled.pending], env, { nowNs: () => newest }), 0);
    assert.equal(
      persistArchiveSummaries([settled.pending], env, {
        nowNs: () => newest + TWO_SECONDS_NS + 1n,
      }),
      1,
    );
  });
});

void test("racy-stat guard refuses to trust cached entry within 2 s of now", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const head = '{"event":"usage","pad":"' + "a".repeat(4500) + '"}\n';
    const mid1 = '{"event":"select","provider":"old"}\n';
    const mid2 = '{"event":"select","provider":"new"}\n';
    const tail = '{"event":"usage","pad":"' + "z".repeat(4500) + '"}\n';
    writeFileSync(archive, head + mid1 + tail);
    const newest = newestNs(archive);
    const settledNow = () => newest + TWO_SECONDS_NS + 1n;

    const cold = loadArchiveSummary(archive, SPEC, env, { nowNs: settledNow });
    assert.ok(cold.pending !== undefined);
    assert.equal(persistArchiveSummaries([cold.pending], env, { nowNs: settledNow }), 1);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined && existsSync(cacheFile));

    const warmSettled = loadArchiveSummary(archive, SPEC, env, { nowNs: settledNow });
    assert.equal(warmSettled.hit, true);

    const racyRead = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => newest + TWO_SECONDS_NS,
    });
    assert.equal(racyRead.hit, false);
    assert.equal(racyRead.pending, undefined);

    writeFileSync(archive, head + mid2 + tail);
    const racyAfterEdit = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => newestNs(archive) + 1_000_000n,
    });
    assert.equal(racyAfterEdit.hit, false);
    assert.equal(racyAfterEdit.pending, undefined);
    assert.equal(racyAfterEdit.summary.rows[0]?.provider, "new");
  });
});

void test("racy-stat guard uses newest of mtimeNs and ctimeNs", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"p1"}\n');
    const oldMtime = new Date("2025-01-01T00:00:00.000Z");
    utimesSync(archive, oldMtime, oldMtime);
    const st = statSync(archive, { bigint: true });
    assert.ok(st.ctimeNs > st.mtimeNs);
    const cold = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => st.ctimeNs + TWO_SECONDS_NS + 1n,
    });
    assert.ok(cold.pending !== undefined);
    assert.equal(
      persistArchiveSummaries([cold.pending], env, {
        nowNs: () => st.ctimeNs + TWO_SECONDS_NS + 1n,
      }),
      1,
    );
    const basedOnOlderMtimeOnly = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => st.mtimeNs + TWO_SECONDS_NS + 1n,
    });
    assert.equal(basedOnOlderMtimeOnly.hit, false);
    assert.equal(
      loadArchiveSummary(archive, SPEC, env, {
        nowNs: () => st.ctimeNs + TWO_SECONDS_NS + 1n,
      }).hit,
      true,
    );
  });
});

void test("default clock refuses to save a just-written archive", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"p1"}\n');
    const loaded = loadArchiveSummary(archive, SPEC, env);
    assert.equal(loaded.hit, false);
    assert.equal(loaded.pending, undefined);
    assert.equal(persistArchiveSummaries([], env), 0);
  });
});

void test("racy-stat guard uses mtimeNs when mtimeNs is newer than ctimeNs", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"p1"}\n');
    const futureMtime = new Date(Date.now() + 60_000);
    utimesSync(archive, futureMtime, futureMtime);
    const st = statSync(archive, { bigint: true });
    assert.ok(st.mtimeNs > st.ctimeNs);
    const settledMtime = () => st.mtimeNs + TWO_SECONDS_NS + 1n;
    const cold = loadArchiveSummary(archive, SPEC, env, { nowNs: settledMtime });
    assert.ok(cold.pending !== undefined);
    assert.equal(persistArchiveSummaries([cold.pending], env, { nowNs: settledMtime }), 1);

    const basedOnOlderCtimeOnly = loadArchiveSummary(archive, SPEC, env, {
      nowNs: () => st.ctimeNs + TWO_SECONDS_NS + 1n,
    });
    assert.equal(basedOnOlderCtimeOnly.hit, false);
    assert.equal(basedOnOlderCtimeOnly.pending, undefined);
    assert.equal(loadArchiveSummary(archive, SPEC, env, { nowNs: settledMtime }).hit, true);
  });
});

void test("non-strict callers are rejected at runtime", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"p1"}\n');
    const nonStrict = { ...SPEC, strict: false } as unknown as LedgerSummarySpec;
    assert.throws(
      () => summaryVersion(nonStrict),
      (err: unknown) => err instanceof Error && err.message.includes("strict"),
    );
    assert.throws(
      () => loadArchiveSummary(archive, nonStrict, env),
      (err: unknown) => err instanceof Error && err.message.includes("strict"),
    );
    assert.throws(
      () => loadArchiveSummaries([archive], nonStrict, env),
      (err: unknown) => err instanceof Error && err.message.includes("strict"),
    );
  });
});
