import assert from "node:assert/strict";
import {
  appendFileSync,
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
  LEDGER_SUMMARY_FORMAT,
  ledgerCacheDir,
  loadArchiveSummaries,
  loadArchiveSummary,
  loadGovernanceArchive,
  persistArchiveSummaries,
  type ArchiveKey,
  type LedgerSummarySpec,
} from "./ledger-cache.ts";
import { entriesOf, type Row } from "./ledger.ts";

const SETTLED = { nowNs: () => BigInt(Date.now()) * 1_000_000n + 10_000_000_000n };
const SPEC: LedgerSummarySpec = {
  strict: true,
  keptEvents: ["select", "review-round", "complete", "capacity"],
  unrankedEvents: ["filing", "report"],
};
const KEPT = new Set<unknown>(SPEC.keptEvents);
const UNRANKED = new Set<unknown>(SPEC.unrankedEvents);
const MAX_CACHE_BYTES = 128 * 1024 * 1024;

function withSandbox(
  run: (root: string, ledgerDir: string, env: Record<string, string>) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-cache-edges-"));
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

void test("F1: same-size edit outside head and tail with mtime restored invalidates via ctimeNs", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const head = '{"event":"usage","pad":"' + "a".repeat(4500) + '"}\n';
    const mid1 = '{"event":"select","provider":"aaa"}\n';
    const mid2 = '{"event":"select","provider":"bbb"}\n';
    const tail = '{"event":"usage","pad":"' + "z".repeat(4500) + '"}\n';
    assert.equal(mid1.length, mid2.length);
    writeFileSync(archive, head + mid1 + tail);
    const fixedTime = new Date("2026-01-03T00:00:00.000Z");
    utimesSync(archive, fixedTime, fixedTime);
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    const firstKey = cold.pending[0]?.summary.key;
    assert.ok(firstKey !== undefined);
    assert.equal(typeof firstKey.ctimeNs, "string");
    assert.equal(loadArchiveSummaries([archive], SPEC, env, SETTLED).hits, 1);

    writeFileSync(archive, head + mid2 + tail);
    utimesSync(archive, fixedTime, fixedTime);
    const after = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(after.hits, 0);
    assert.equal(after.rows[0]?.provider, "bbb");
    const nextKey = after.pending[0]?.summary.key;
    assert.ok(nextKey !== undefined);
    assert.equal(nextKey.ino, firstKey.ino);
    assert.equal(nextKey.size, firstKey.size);
    assert.equal(nextKey.mtimeNs, firstKey.mtimeNs);
    assert.equal(nextKey.anchorHash, firstKey.anchorHash);
    assert.notEqual(nextKey.ctimeNs, firstKey.ctimeNs);
  });
});

void test("F3: differential test with file over 256 KiB and single line over 256 KiB", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const longPad = "m".repeat(270 * 1024);
    const lines = [
      '{"event":"select","provider":"first","i":1}',
      `{"event":"select","provider":"long","pad":"${longPad}"}`,
      '{"event":"filing","ref":"r-mid"}',
      ...Array.from(
        { length: 120 },
        (_, i) => `{"event":"usage","i":${i},"pad":"${"q".repeat(120)}"}`,
      ),
      '{"event":"select","provider":"last","i":2}',
    ];
    const content = lines.join("\n") + "\n";
    assert.ok(content.length > 256 * 1024);
    writeFileSync(archive, content);

    const directRows: Row[] = [];
    const directUnranked: Row[] = [];
    let directChars = 0;
    for (const [, row, chars] of entriesOf(ledgerDir, undefined, true)) {
      if (!KEPT.has(row.event) && !UNRANKED.has(row.event)) continue;
      directChars += chars;
      (KEPT.has(row.event) ? directRows : directUnranked).push(row);
    }
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(cold.hits, 0);
    assert.equal(cold.strict_invalid, false);
    assert.deepEqual(cold.rows, directRows);
    assert.deepEqual(cold.unranked, directUnranked);
    assert.equal(cold.line_count, lines.length);
    assert.equal(cold.retained_chars, directChars);
    assert.equal(persistArchiveSummaries(cold.pending, env, SETTLED), 1);
    const warm = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(warm.hits, 1);
    assert.equal(warm.strict_invalid, false);
    assert.deepEqual(warm.rows, directRows);
    assert.deepEqual(warm.unranked, directUnranked);
    assert.equal(warm.line_count, lines.length);
    assert.equal(warm.retained_chars, directChars);
  });
});

void test("F3: file changing during read omits pending write", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"before"}\n');
    const loaded = loadArchiveSummary(archive, SPEC, env, {
      ...SETTLED,
      afterRead: () => {
        writeFileSync(archive, '{"event":"select","provider":"after-change"}\n');
      },
    });
    assert.equal(loaded.hit, false);
    assert.equal(loaded.summary.rows[0]?.provider, "before");
    assert.equal(loaded.pending, undefined);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined && !existsSync(cacheFile));
  });
});

void test("rotated archive summaries count CRLF across a read boundary", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const row = '{"event":"select","provider":"p1"}';
    const prefix = row.padEnd(256 * 1024 - 1);
    writeFileSync(archive, `${prefix}\r\n\r\n${row}\n`);
    const selection = loadArchiveSummary(archive, SPEC, env, SETTLED).summary;
    assert.equal(selection.strict_invalid, false);
    assert.equal(selection.line_count, 3);
    assert.equal(selection.retained_chars, prefix.length + row.length);
    const governance = loadGovernanceArchive(archive, env, SETTLED).summary;
    assert.equal(governance.malformedLine, null);
    assert.equal(governance.lineCount, 3);
    assert.deepEqual(
      governance.entries.map(([offset]) => offset),
      [0, 2],
    );
  });
});

void test("rotated archive summaries count an empty first line", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '\n{"event":"select"}\r\n');
    const { summary } = loadArchiveSummary(archive, SPEC, env, SETTLED);
    assert.equal(summary.strict_invalid, false);
    assert.equal(summary.line_count, 2);
    assert.deepEqual(summary.rows, [{ event: "select" }]);
  });
});

void test("a BOM in a rotated CRLF archive marks line 1 malformed", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    for (const first of ["\ufeff", '\ufeff{"event":"usage"}']) {
      writeFileSync(archive, `${first}\r\n{"event":"select"}\r\n`);
      assert.equal(loadArchiveSummary(archive, SPEC, env, SETTLED).summary.strict_invalid, true);
      const governance = loadGovernanceArchive(archive, env, SETTLED).summary;
      assert.deepEqual(governance.malformedLine, { line: 1 });
      assert.deepEqual(
        governance.entries.map(([offset]) => offset),
        [1],
      );
    }
  });
});

void test("F3: bare carriage returns and invalid UTF-8 throw", () => {
  withSandbox((_root, ledgerDir, env) => {
    const bareCr = join(ledgerDir, "ledger.jsonl.archive-cr");
    writeFileSync(bareCr, '{"event":"select","provider":"p1"}\r{"event":"usage"}\n');
    assert.throws(
      () => loadArchiveSummary(bareCr, SPEC, env, SETTLED),
      (err: unknown) => err instanceof Error && err.message.includes("carriage returns"),
    );

    const badUtf8 = join(ledgerDir, "ledger.jsonl.archive-utf8");
    writeFileSync(badUtf8, Buffer.from([0x7b, 0x22, 0xff, 0x22, 0x7d, 0x0a]));
    assert.throws(
      () => loadArchiveSummary(badUtf8, SPEC, env, SETTLED),
      (err: unknown) => err instanceof Error && err.message.includes("not UTF-8"),
    );
  });
});

void test("F3: usage row with 1e400 sets strict_invalid", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"usage","n":1e400}\n');
    const cold = loadArchiveSummary(archive, SPEC, env, SETTLED);
    assert.equal(cold.summary.strict_invalid, true);
    assert.equal(cold.summary.line_count, 1);
    assert.equal(
      persistArchiveSummaries(cold.pending === undefined ? [] : [cold.pending], env, SETTLED),
      1,
    );
    const warm = loadArchiveSummary(archive, SPEC, env, SETTLED);
    assert.equal(warm.hit, true);
    assert.equal(warm.summary.strict_invalid, true);
  });
});

void test("F3: each key field mismatch and tail anchor edit invalidates cache", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const head = '{"event":"usage","pad":"' + "h".repeat(4500) + '"}\n';
    const tail1 = '{"event":"select","provider":"tail-a"}\n';
    const tail2 = '{"event":"select","provider":"tail-b"}\n';
    assert.equal(tail1.length, tail2.length);
    writeFileSync(archive, head + tail1);
    const cold = loadArchiveSummary(archive, SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending === undefined ? [] : [cold.pending], env, SETTLED);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined);
    const saved = JSON.parse(readFileSync(cacheFile, "utf8")) as {
      key: ArchiveKey;
      version: string;
    };
    assert.equal(loadArchiveSummary(archive, SPEC, env, SETTLED).hit, true);

    const keyFields: (keyof ArchiveKey)[] = [
      "size",
      "dev",
      "ino",
      "mtimeNs",
      "ctimeNs",
      "anchorHash",
    ];
    for (const field of keyFields) {
      const nextKey = { ...saved.key, [field]: `${saved.key[field]}1` };
      writeFileSync(cacheFile, JSON.stringify({ ...saved, key: nextKey }));
      const loaded = loadArchiveSummary(archive, SPEC, env, SETTLED);
      assert.equal(loaded.hit, false, `key field ${field} must invalidate`);
    }
    writeFileSync(
      cacheFile,
      JSON.stringify({ ...saved, key: { ...saved.key, format: LEDGER_SUMMARY_FORMAT + 1 } }),
    );
    assert.equal(
      loadArchiveSummary(archive, SPEC, env, SETTLED).hit,
      false,
      "format mismatch must invalidate",
    );
    writeFileSync(cacheFile, JSON.stringify({ ...saved, version: "f".repeat(64) }));
    assert.equal(
      loadArchiveSummary(archive, SPEC, env, SETTLED).hit,
      false,
      "version mismatch must invalidate",
    );

    persistArchiveSummaries(cold.pending === undefined ? [] : [cold.pending], env, SETTLED);
    assert.equal(loadArchiveSummary(archive, SPEC, env, SETTLED).hit, true);
    const fixedTime = new Date("2026-01-04T00:00:00.000Z");
    utimesSync(archive, fixedTime, fixedTime);
    const withTail1 = loadArchiveSummary(archive, SPEC, env, SETTLED);
    persistArchiveSummaries(
      withTail1.pending === undefined ? [] : [withTail1.pending],
      env,
      SETTLED,
    );
    writeFileSync(archive, head + tail2);
    utimesSync(archive, fixedTime, fixedTime);
    const tailAfter = loadArchiveSummary(archive, SPEC, env, SETTLED);
    assert.equal(tailAfter.hit, false);
    assert.equal(tailAfter.summary.rows[0]?.provider, "tail-b");
    assert.notEqual(tailAfter.summary.key.anchorHash, withTail1.summary.key.anchorHash);
  });
});

void test("F3: stopOnInvalid halts batch before reading later archives", () => {
  withSandbox((_root, ledgerDir, env) => {
    const a1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const a2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    writeFileSync(a1, '{"event":"select"\n');
    writeFileSync(a2, '{"event":"select","provider":"later"}\n');
    const stopped = loadArchiveSummaries([a1, a2], SPEC, env, { stopOnInvalid: true, ...SETTLED });
    assert.equal(stopped.strict_invalid, true);
    assert.equal(stopped.hits + stopped.misses, 1);
    assert.equal(stopped.line_count, 1);
    assert.equal(stopped.rows.length, 0);

    const continued = loadArchiveSummaries([a1, a2], SPEC, env, {
      stopOnInvalid: false,
      ...SETTLED,
    });
    assert.equal(continued.strict_invalid, true);
    assert.equal(continued.hits + continued.misses, 2);
    assert.equal(continued.line_count, 2);
    assert.equal(continued.rows.length, 1);
  });
});

void test("F3: valid cache padded over MAX_CACHE_BYTES with spaces is treated as miss", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"p1"}\n');
    const cold = loadArchiveSummary(archive, SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending === undefined ? [] : [cold.pending], env, SETTLED);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined);
    const spaces = Buffer.alloc(1024 * 1024, 0x20);
    for (let i = 0; i < 128; i++) appendFileSync(cacheFile, spaces);
    assert.ok(statSync(cacheFile).size > MAX_CACHE_BYTES);
    const loaded = loadArchiveSummary(archive, SPEC, env, SETTLED);
    assert.equal(loaded.hit, false);
    assert.equal(loaded.summary.rows[0]?.provider, "p1");
  });
});

void test("F3: symlinked archive is refused without following", () => {
  withSandbox((root, ledgerDir, env) => {
    const real = join(root, "real-archive");
    const link = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(real, '{"event":"select","provider":"p1"}\n');
    symlinkSync(real, link);
    assert.throws(() => loadArchiveSummary(link, SPEC, env, SETTLED));
  });
});

void test("F3: atomic persist replaces inode, keeps 0600, and handles rename failure cleanly", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, '{"event":"select","provider":"v1"}\n');
    const c1 = loadArchiveSummary(archive, SPEC, env, SETTLED);
    assert.equal(
      persistArchiveSummaries(c1.pending === undefined ? [] : [c1.pending], env, SETTLED),
      1,
    );
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined);
    const ino1 = statSync(cacheFile, { bigint: true }).ino;
    assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
    assert.equal(
      persistArchiveSummaries(c1.pending === undefined ? [] : [c1.pending], env, SETTLED),
      1,
    );
    const ino2 = statSync(cacheFile, { bigint: true }).ino;
    assert.notEqual(ino2, ino1);
    assert.equal(statSync(cacheFile).mode & 0o777, 0o600);

    rmSync(cacheFile);
    mkdirSync(cacheFile);
    assert.equal(
      persistArchiveSummaries(c1.pending === undefined ? [] : [c1.pending], env, SETTLED),
      0,
    );
    const dir = ledgerCacheDir(env);
    assert.ok(dir !== undefined);
    assert.equal(
      readdirSync(dir).some((name) => name.endsWith(".tmp")),
      false,
    );
  });
});

void test("F4: -0 and -0.0 in kept and unranked rows match direct read and are not cached as 0", () => {
  withSandbox((_root, ledgerDir, env) => {
    const a1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const a2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    const a3 = join(ledgerDir, "ledger.jsonl.archive-0000000000000003");
    writeFileSync(a1, '{"event":"select","n":-0}\n');
    writeFileSync(a2, '{"event":"select","x":-0.0}\n');
    writeFileSync(a3, '{"event":"filing","n":-0}\n');
    const direct = [...entriesOf(ledgerDir, undefined, true)].map(([, row]) => row);
    const loaded = loadArchiveSummaries([a1, a2, a3], SPEC, env, SETTLED);
    assert.equal(loaded.pending.length, 0);
    assert.equal(persistArchiveSummaries(loaded.pending, env, SETTLED), 0);
    assert.equal(Object.is(loaded.rows[0]?.n, -0), true);
    assert.equal(Object.is(direct[0]?.n, -0), true);
    const row1 = loaded.rows[1];
    assert.ok(row1 !== undefined);
    assert.deepEqual(row1, direct[1]);
    assert.equal(Object.is((row1.x as Record<string, unknown>)["\u0000float"], -0), true);
    assert.equal(Object.is(loaded.unranked[0]?.n, -0), true);
    assert.equal(Object.is(direct[2]?.n, -0), true);
    const second = loadArchiveSummaries([a1, a2, a3], SPEC, env, SETTLED);
    assert.equal(second.hits, 0);
    assert.equal(Object.is(second.rows[0]?.n, -0), true);
    assert.equal(Object.is(second.unranked[0]?.n, -0), true);
  });
});

void test("F7: maxRetainedChars stops batch load on cumulative total across archives", () => {
  withSandbox((_root, ledgerDir, env) => {
    const a1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const a2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    const a3 = join(ledgerDir, "ledger.jsonl.archive-0000000000000003");
    const line1 = '{"event":"select","provider":"p1","note":"1234567890"}\n';
    const line2 = '{"event":"select","provider":"p2","note":"abcdefghij"}\n';
    const line3 = '{"event":"select","provider":"p3","note":"0987654321"}\n';
    writeFileSync(a1, line1);
    writeFileSync(a2, line2);
    writeFileSync(a3, line3);
    const cap = line1.length + 10;
    assert.ok(line1.length - 1 < cap && line2.length - 1 < cap);
    const capped = loadArchiveSummaries([a1, a2, a3], SPEC, env, {
      maxRetainedChars: cap,
      ...SETTLED,
    });
    assert.equal(capped.retained_exceeded, true);
    assert.equal(capped.hits + capped.misses, 2);
    assert.equal(capped.rows.length, 2);
    const uncapped = loadArchiveSummaries([a1, a2, a3], SPEC, env, {
      maxRetainedChars: 10_000,
      ...SETTLED,
    });
    assert.equal(uncapped.retained_exceeded, false);
    assert.equal(uncapped.hits + uncapped.misses, 3);
    assert.equal(uncapped.rows.length, 3);
  });
});
