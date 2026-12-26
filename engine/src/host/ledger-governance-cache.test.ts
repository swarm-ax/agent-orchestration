import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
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
  GOVERNANCE_DROPPED_EVENTS,
  ledgerCacheDir,
  loadArchiveReduced,
  loadArchiveSummary,
  loadGovernanceArchive,
  loadGovernanceArchives,
  persistArchiveSummaries,
  persistGovernanceSummaries,
  persistReducedWrites,
  type LedgerSummarySpec,
  type ReducedArchiveSpec,
} from "./ledger-cache.ts";
import { entriesOf } from "./ledger.ts";

const TWO_SECONDS_NS = 2_000_000_000n;

function withSandbox(
  run: (root: string, ledgerDir: string, env: Record<string, string>) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-gov-cache-"));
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

void test("governance-summary denylist drops only usage/gate/quota-sample and keeps all other valid rows", () => {
  withSandbox((_root, ledgerDir, env) => {
    assert.deepEqual([...GOVERNANCE_DROPPED_EVENTS].sort(), ["gate", "quota-sample", "usage"]);
    const keptSample = [
      "review-round",
      "review-cap",
      "implementation",
      "self-review",
      "merge-review-chain",
      "select",
      "select-receipt",
      "select-floor",
      "dispatch-check",
      "dispatch",
      "dispatch-hold",
      "dispatch-exempt",
      "escalate",
      "retro",
      "complete",
      "filing",
      "failure",
      "friction",
      "report",
      "retro-upstream",
      "revert",
      "handback-receipt",
      "capacity",
      "capacity-success",
      "instance-hold",
      "stalled-tick",
      "board-nudge",
      "runtime-evidence",
      "identity-correction",
      "ReviewFindingAdjudicated",
      "scope",
      "plan",
      "future-unknown-event",
    ];
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const lines = [
      '{"event":"usage","tokens":999}',
      ...keptSample.map((ev, i) => JSON.stringify({ event: ev, seq: i })),
      '{"event":"gate","gate":"review","result":"pass"}',
      "",
      '{"event":"quota-sample","provider":"p1"}',
      '{"event":"us\\u0061ge","tokens":1}',
    ];
    writeFileSync(archive, lines.join("\n") + "\n");
    const nowNs = settledClock(archive);

    // Cold read: must NOT create cache directory or files before explicit persist
    const cold = loadGovernanceArchive(archive, env, { nowNs });
    assert.equal(cold.hit, false);
    assert.equal(cold.summary.malformedLine, null);
    assert.equal(cold.summary.lineCount, lines.length);
    assert.equal(cold.summary.entries.length, keptSample.length);
    const keptEvents = new Set(cold.summary.entries.map(([, row]) => row.event));
    for (const ev of keptSample) assert.equal(keptEvents.has(ev), true, `archived ${ev} survives`);
    const firstEntry = cold.summary.entries[0];
    assert.ok(firstEntry !== undefined);
    assert.equal(firstEntry[0], 1);
    assert.equal(firstEntry[1].event, keptSample[0]);
    assert.ok(cold.pending !== undefined);
    const cacheDir = ledgerCacheDir(env);
    assert.ok(cacheDir !== undefined);
    assert.equal(existsSync(cacheDir), false);

    // Explicit persist outside lock/Defer path
    assert.equal(persistGovernanceSummaries([cold.pending], env, { nowNs }), 1);

    // Warm read hits cache with bit-for-bit identical projection
    const warm = loadGovernanceArchive(archive, env, { nowNs });
    assert.equal(warm.hit, true);
    assert.equal(warm.pending, undefined);
    assert.deepEqual(warm.summary, cold.summary);
  });
});

void test("governance-summary preserves malformedLine on corrupt rotated archives across warm hits", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(
      archive1,
      [
        '{"event":"usage","n":1}',
        "",
        '{"event":"review-round","repo":"r","ref":"#1"}',
        "{corrupt json on line 4",
        '{"event":"review-cap","repo":"r","ref":"#1"}',
      ].join("\n") + "\n",
    );
    const now1 = settledClock(archive1);
    const cold1 = loadGovernanceArchive(archive1, env, { nowNs: now1 });
    assert.equal(cold1.hit, false);
    assert.deepEqual(cold1.summary.malformedLine, { line: 4 });
    assert.equal(cold1.summary.entries.length, 2);
    assert.ok(cold1.pending !== undefined);
    assert.equal(persistGovernanceSummaries([cold1.pending], env, { nowNs: now1 }), 1);

    const warm1 = loadGovernanceArchive(archive1, env, { nowNs: now1 });
    assert.equal(warm1.hit, true);
    assert.deepEqual(warm1.summary.malformedLine, { line: 4 });
    assert.deepEqual(warm1.summary, cold1.summary);

    // Non-object JSON (array) also records exact 1-based line number
    const archive2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    writeFileSync(archive2, '{"event":"usage"}\n[1,2,3]\n{"event":"select"}\n');
    const now2 = settledClock(archive2);
    const cold2 = loadGovernanceArchive(archive2, env, { nowNs: now2 });
    assert.deepEqual(cold2.summary.malformedLine, { line: 2 });
  });
});

void test("loadGovernanceArchives batches global positions, stopOnInvalid, and maxRetainedChars", () => {
  withSandbox((_root, ledgerDir, env) => {
    const a1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const a2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    writeFileSync(a1, '{"event":"usage"}\n{"event":"review-round","id":"r1"}\n');
    writeFileSync(a2, '{"event":"usage"}\n123\n{"event":"review-cap","id":"c1"}\n');
    const nowNs = () => BigInt(Date.now()) * 1_000_000n + 10_000_000_000n;

    const batch = loadGovernanceArchives([a1, a2], env, { nowNs });
    assert.equal(batch.hits, 0);
    assert.equal(batch.misses, 2);
    assert.equal(batch.lineCount, 5);
    assert.deepEqual(
      batch.entries.map(([pos, row]) => [pos, row.event]),
      [
        [1, "review-round"],
        [4, "review-cap"],
      ],
    );
    assert.deepEqual(batch.firstMalformed, { archivePath: a2, line: 2 });
    assert.equal(batch.pending.length, 2);
    assert.equal(persistGovernanceSummaries(batch.pending, env, { nowNs }), 2);

    const warmBatch = loadGovernanceArchives([a1, a2], env, { nowNs });
    assert.equal(warmBatch.hits, 2);
    assert.equal(warmBatch.misses, 0);
    assert.deepEqual(warmBatch.firstMalformed, { archivePath: a2, line: 2 });
    assert.deepEqual(warmBatch.entries, batch.entries);

    // stopOnInvalid stops right after the corrupt archive
    const a3 = join(ledgerDir, "ledger.jsonl.archive-0000000000000003");
    writeFileSync(a3, '{"event":"select","id":"s3"}\n');
    const stopped = loadGovernanceArchives([a1, a2, a3], env, { nowNs, stopOnInvalid: true });
    assert.equal(stopped.hits, 2);
    assert.equal(stopped.misses, 0);
    assert.deepEqual(stopped.firstMalformed, { archivePath: a2, line: 2 });

    // maxRetainedChars caps retention
    const capped = loadGovernanceArchives([a1, a2], env, { nowNs, maxRetainedChars: 5 });
    assert.equal(capped.retainedExceeded, true);
  });
});

void test("governance-summary respects 2 s racy-stat guard, afterRead mutation, AO_LEDGER_CACHE=0, and CRLF", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"review-round","ref":"#1"}\n');
    const st = statSync(archive, { bigint: true });
    const newest = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;

    // Within 2 s window -> not persisted
    const racy = loadGovernanceArchive(archive, env, { nowNs: () => newest + TWO_SECONDS_NS });
    assert.equal(racy.hit, false);
    assert.equal(racy.pending, undefined);

    // Stat mutated during afterRead -> not persisted
    const moved = loadGovernanceArchive(archive, env, {
      nowNs: () => newest + TWO_SECONDS_NS + 1n,
      afterRead: () => {
        const next = new Date(Date.now() + 10_000);
        utimesSync(archive, next, next);
      },
    });
    assert.equal(moved.pending, undefined);

    // AO_LEDGER_CACHE=0 -> disabled
    const disabled = loadGovernanceArchive(
      archive,
      { ...env, AO_LEDGER_CACHE: "0" },
      { nowNs: settledClock(archive) },
    );
    assert.equal(disabled.hit, false);
    assert.equal(disabled.pending, undefined);

    // Negative zero in row -> not persisted (preserves exact value)
    const negZero = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    writeFileSync(negZero, '{"event":"review-round","delta":-0}\n');
    const nz = loadGovernanceArchive(negZero, env, { nowNs: settledClock(negZero) });
    assert.equal(nz.pending, undefined);

    const cr = join(ledgerDir, "ledger.jsonl.archive-0000000000000003");
    writeFileSync(cr, '{"event":"review-round"}\r\n');
    const { summary } = loadGovernanceArchive(cr, env, { nowNs: settledClock(cr) });
    assert.equal(summary.malformedLine, null);
    assert.equal(summary.lineCount, 1);
    assert.deepEqual(summary.entries, [[0, { event: "review-round" }]]);

    writeFileSync(cr, '{"event":"review-round"}\r');
    assert.throws(() => loadGovernanceArchive(cr, env, { nowNs: settledClock(cr) }), {
      message: "ledger has carriage returns",
    });
  });
});

void test("governance-summary does not collide with select or tick cache profiles", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(
      archive,
      '{"event":"usage","tier_thread":"t1","service_tier":"fast"}\n{"event":"select","provider":"p1"}\n{"event":"review-round","ref":"#9"}\n',
    );
    const nowNs = settledClock(archive);

    // 1. Existing select profile
    const selectSpec: LedgerSummarySpec = {
      strict: true,
      keptEvents: ["select", "review-round"],
      unrankedEvents: [],
    };
    const selCold = loadArchiveSummary(archive, selectSpec, env, { nowNs });
    assert.ok(selCold.pending !== undefined);
    assert.equal(persistArchiveSummaries([selCold.pending], env, { nowNs }), 1);
    const selPath = cachePathForArchive(archive, env);
    assert.ok(selPath !== undefined);
    const selBefore = readFileSync(selPath, "utf8");

    // 2. Existing tick-style reduced profile
    const tickSpec: ReducedArchiveSpec<{ count: number }> = {
      id: "tick-tier-runs",
      version: 1,
      reduce: () => ({ count: 1 }),
      parse: (v) =>
        typeof v === "object" && v !== null && typeof (v as { count?: unknown }).count === "number"
          ? { count: (v as { count: number }).count }
          : undefined,
    };
    const tickCold = loadArchiveReduced(archive, tickSpec, env, { nowNs });
    assert.ok(tickCold.pending !== undefined);
    assert.equal(persistReducedWrites([tickCold.pending], env, { nowNs }), 1);

    // 3. New governance-summary profile
    const govCold = loadGovernanceArchive(archive, env, { nowNs });
    assert.equal(govCold.hit, false);
    assert.ok(govCold.pending !== undefined);
    assert.equal(persistGovernanceSummaries([govCold.pending], env, { nowNs }), 1);

    // Verify 3 distinct cache files and all 3 profiles hit cleanly
    const dir = ledgerCacheDir(env);
    assert.ok(dir !== undefined);
    assert.equal(readdirSync(dir).length, 3);
    assert.equal(readFileSync(selPath, "utf8"), selBefore);
    assert.equal(loadArchiveSummary(archive, selectSpec, env, { nowNs }).hit, true);
    assert.equal(loadArchiveReduced(archive, tickSpec, env, { nowNs }).hit, true);
    assert.equal(loadGovernanceArchive(archive, env, { nowNs }).hit, true);
  });
});

void test("differential parity: physical pos and lineCount match direct entriesOf with prepended, interleaved, and appended usage rows", () => {
  withSandbox((_root, ledgerDir, env) => {
    const a1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const a2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    const seg1 = [
      '{"event":"usage","n":0}',
      '{"event":"usage","n":1}',
      '{"event":"review-round","id":"r1"}',
      '{"event":"usage","n":2}',
      "",
      '{"event":"complete","id":"c1"}',
      '{"event":"usage","n":3}',
    ];
    const seg2 = [
      '{"event":"usage","n":4}',
      '{"event":"filing","id":"f1"}',
      '{"event":"usage","n":5}',
      '{"event":"failure","id":"fa1"}',
      '{"event":"friction","id":"fr1"}',
      '{"event":"usage","n":6}',
      '{"event":"usage","n":7}',
    ];
    writeFileSync(a1, seg1.join("\n") + "\n");
    writeFileSync(a2, seg2.join("\n") + "\n");
    const droppedSet = new Set<unknown>(GOVERNANCE_DROPPED_EVENTS);
    const direct: [number, Record<string, unknown>][] = [];
    for (const [pos, row] of entriesOf(ledgerDir, undefined, true)) {
      if (!droppedSet.has(row.event)) direct.push([pos, row]);
    }
    const nowNs = () => BigInt(Date.now()) * 1_000_000n + 10_000_000_000n;

    const cold = loadGovernanceArchives([a1, a2], env, { nowNs });
    assert.equal(cold.lineCount, seg1.length + seg2.length);
    assert.deepEqual(cold.entries, direct);
    assert.equal(persistGovernanceSummaries(cold.pending, env, { nowNs }), 2);

    const warm = loadGovernanceArchives([a1, a2], env, { nowNs });
    assert.equal(warm.hits, 2);
    assert.equal(warm.lineCount, seg1.length + seg2.length);
    assert.deepEqual(warm.entries, direct);
  });
});
