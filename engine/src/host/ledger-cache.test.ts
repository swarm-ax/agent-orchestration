import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  renameSync,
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
  persistArchiveSummaries,
  summaryVersion,
  type LedgerSummarySpec,
} from "./ledger-cache.ts";
import { entriesOf, type Row } from "./ledger.ts";

const SETTLED = { nowNs: () => BigInt(Date.now()) * 1_000_000n + 10_000_000_000n };
const SPEC: LedgerSummarySpec = {
  strict: true,
  keptEvents: ["select", "review-round", "complete", "capacity"],
  unrankedEvents: ["filing", "report"],
};

const DIRECT_KEPT = new Set<unknown>(SPEC.keptEvents);
const DIRECT_UNRANKED = new Set<unknown>(SPEC.unrankedEvents);

function withSandbox(
  run: (root: string, ledgerDir: string, env: Record<string, string>) => void,
): void {
  const root = mkdtempSync(join(tmpdir(), "ao-ledger-cache-test-"));
  const home = join(root, "home");
  const cache = join(root, "xdg-cache");
  const ledgerDir = join(root, "ledger");
  mkdirSync(home, { recursive: true });
  mkdirSync(ledgerDir, { recursive: true });
  try {
    run(root, ledgerDir, { HOME: home, XDG_CACHE_HOME: cache });
  } finally {
    try {
      chmodSync(cache, 0o700);
    } catch {
      void 0;
    }
    const summaryDir = join(cache, "agent-orchestration", "ledger-summary");
    try {
      chmodSync(summaryDir, 0o700);
    } catch {
      void 0;
    }
    rmSync(root, { recursive: true, force: true });
  }
}

function directRead(ledgerDir: string): {
  rows: Row[];
  unranked: Row[];
  line_count: number;
  strict_invalid: boolean;
  retained_chars: number;
} {
  const rows: Row[] = [];
  const unranked: Row[] = [];
  let retained_chars = 0;
  let strict_invalid = false;
  try {
    for (const [, row, chars] of entriesOf(ledgerDir, undefined, true)) {
      const event = row.event;
      if (!DIRECT_KEPT.has(event) && !DIRECT_UNRANKED.has(event)) continue;
      retained_chars += chars;
      (DIRECT_KEPT.has(event) ? rows : unranked).push(row);
    }
  } catch {
    strict_invalid = true;
  }
  const names = readdirSync(ledgerDir)
    .filter((name) => name.startsWith("ledger.jsonl.archive-"))
    .sort();
  let line_count = 0;
  for (const name of names) {
    const raw = readFileSync(join(ledgerDir, name), "utf8");
    if (raw === "") continue;
    line_count += raw.split("\n").length - Number(raw.endsWith("\n"));
  }
  return { rows, unranked, line_count, strict_invalid, retained_chars };
}

function sampleArchive(extra = ""): string {
  return (
    [
      '{"event":"usage","run_key":"r1","tokens":100}',
      '{"event":"select","provider":"p1","model":"m1","score":1.5}',
      '{"event":"filing","ref":"https://example/1"}',
      '{"event":"gate","gate":"review","result":"pass"}',
      '{"event":"review-round","ref":"r1","result":"clean"}',
      '{"event":"report","id":"rep-1"}',
      "",
      '{"event":"sel\\u0065ct","provider":"p2","model":"m2"}',
      '{"event":"complete","outcome":"done","note":"ok"}',
    ].join("\n") +
    "\n" +
    extra
  );
}

void test("ledgerCacheDir uses XDG_CACHE_HOME and falls back to HOME/.cache", () => {
  assert.equal(
    ledgerCacheDir({ XDG_CACHE_HOME: "/tmp/custom-cache", HOME: "/tmp/home" }),
    "/tmp/custom-cache/agent-orchestration/ledger-summary",
  );
  assert.equal(
    ledgerCacheDir({ XDG_CACHE_HOME: "", HOME: "/tmp/home" }),
    "/tmp/home/.cache/agent-orchestration/ledger-summary",
  );
  assert.equal(
    ledgerCacheDir({ XDG_CACHE_HOME: "relative/path", HOME: "/tmp/home" }),
    "/tmp/home/.cache/agent-orchestration/ledger-summary",
  );
  assert.equal(ledgerCacheDir({ XDG_CACHE_HOME: "", HOME: "" }), undefined);
});

void test("missing cache falls back to direct read without creating cache dir", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const dir = ledgerCacheDir(env);
    assert.ok(dir !== undefined);
    const loaded = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(loaded.hits, 0);
    assert.equal(loaded.misses, 1);
    assert.equal(loaded.pending.length, 1);
    assert.equal(existsSync(dir), false);
    const direct = directRead(ledgerDir);
    assert.deepEqual(loaded.rows, direct.rows);
    assert.deepEqual(loaded.unranked, direct.unranked);
    assert.equal(loaded.line_count, direct.line_count);
    assert.equal(loaded.strict_invalid, false);
    assert.equal(loaded.retained_chars, direct.retained_chars);
  });
});

void test("explicit persist writes mode 0600 cache and enables warm hits", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(cold.hits, 0);
    assert.equal(persistArchiveSummaries(cold.pending, env, SETTLED), 1);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined && existsSync(cacheFile));
    assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
    const warm = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(warm.hits, 1);
    assert.equal(warm.misses, 0);
    assert.equal(warm.pending.length, 0);
    assert.deepEqual(warm.rows, cold.rows);
    assert.deepEqual(warm.unranked, cold.unranked);
    assert.equal(warm.line_count, cold.line_count);
    assert.equal(warm.strict_invalid, cold.strict_invalid);
    assert.equal(warm.retained_chars, cold.retained_chars);
  });
});

void test("corrupt cache falls back to direct read with same answer", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined);
    const payloads = [
      "not json at all",
      "[]",
      JSON.stringify({
        version: summaryVersion(SPEC),
        key: cold.pending[0]?.summary.key,
        rows: "bad",
      }),
      JSON.stringify({
        ...JSON.parse(readFileSync(cacheFile, "utf8")),
        rows: [{ event: "not-in-spec" }],
      }),
      JSON.stringify({
        ...JSON.parse(readFileSync(cacheFile, "utf8")),
        line_count: -1,
      }),
      JSON.stringify({
        ...JSON.parse(readFileSync(cacheFile, "utf8")),
        strict_invalid: "nope",
      }),
    ];
    for (const payload of payloads) {
      writeFileSync(cacheFile, payload);
      const loaded = loadArchiveSummaries([archive], SPEC, env, SETTLED);
      assert.equal(loaded.hits, 0);
      assert.equal(loaded.misses, 1);
      assert.deepEqual(loaded.rows, cold.rows);
      assert.deepEqual(loaded.unranked, cold.unranked);
      assert.equal(loaded.line_count, cold.line_count);
      assert.equal(loaded.strict_invalid, cold.strict_invalid);
    }
  });
});

void test("truncated cache falls back to direct read with same answer", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined);
    const raw = readFileSync(cacheFile, "utf8");
    writeFileSync(cacheFile, raw.slice(0, Math.floor(raw.length / 2)));
    const loaded = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(loaded.hits, 0);
    assert.equal(loaded.misses, 1);
    assert.deepEqual(loaded.rows, cold.rows);
    assert.equal(loaded.line_count, cold.line_count);
  });
});

void test("older-version and changed-spec caches fall back to direct read", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined);
    const saved = JSON.parse(readFileSync(cacheFile, "utf8")) as Record<string, unknown>;
    const key = saved.key as Record<string, unknown>;
    writeFileSync(
      cacheFile,
      JSON.stringify({ ...saved, key: { ...key, format: LEDGER_SUMMARY_FORMAT - 1 } }),
    );
    const olderFormat = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(olderFormat.hits, 0);
    assert.deepEqual(olderFormat.rows, cold.rows);

    writeFileSync(cacheFile, JSON.stringify({ ...saved, version: "0".repeat(64) }));
    const olderVersion = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(olderVersion.hits, 0);
    assert.deepEqual(olderVersion.rows, cold.rows);

    persistArchiveSummaries(olderVersion.pending, env, SETTLED);
    const wider: LedgerSummarySpec = {
      strict: true,
      keptEvents: [...SPEC.keptEvents, "gate"],
      unrankedEvents: SPEC.unrankedEvents,
    };
    const changedSpec = loadArchiveSummaries([archive], wider, env, SETTLED);
    assert.equal(changedSpec.hits, 0);
    assert.equal(
      changedSpec.rows.some((row) => row.event === "gate"),
      true,
    );
  });
});

void test("unwritable cache falls back cleanly without throwing or leaving temp files", () => {
  withSandbox((root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const blockedCache = join(root, "blocked-file");
    writeFileSync(blockedCache, "not a dir");
    const blockedEnv = { HOME: env.HOME ?? "", XDG_CACHE_HOME: blockedCache };
    const loaded = loadArchiveSummaries([archive], SPEC, blockedEnv, SETTLED);
    assert.equal(loaded.hits, 0);
    assert.equal(persistArchiveSummaries(loaded.pending, blockedEnv, SETTLED), 0);
    const direct = directRead(ledgerDir);
    assert.deepEqual(loaded.rows, direct.rows);

    const roDir = ledgerCacheDir(env);
    assert.ok(roDir !== undefined);
    mkdirSync(roDir, { recursive: true, mode: 0o700 });
    chmodSync(roDir, 0o500);
    const loadedRo = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(loadedRo.hits, 0);
    const wrote = persistArchiveSummaries(loadedRo.pending, env, SETTLED);
    assert.equal(wrote, process.getuid?.() === 0 ? 1 : 0);
    assert.deepEqual(loadedRo.rows, direct.rows);
    const files = readdirSync(roDir);
    assert.equal(
      files.some((name) => name.endsWith(".tmp")),
      false,
    );
  });
});

void test("symlink cache file is ignored as a miss", () => {
  withSandbox((root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    const cacheFile = cachePathForArchive(archive, env);
    assert.ok(cacheFile !== undefined);
    const target = join(root, "real-cache.json");
    writeFileSync(target, readFileSync(cacheFile, "utf8"));
    rmSync(cacheFile);
    symlinkSync(target, cacheFile);
    assert.equal(lstatSync(cacheFile).isSymbolicLink(), true);
    const loaded = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(loaded.hits, 0);
    assert.equal(loaded.misses, 1);
    assert.deepEqual(loaded.rows, cold.rows);
  });
});

void test("archive replaced under the same name invalidates cache even with same size and mtime", () => {
  withSandbox((root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const first = '{"event":"select","provider":"p1","model":"aaa"}\n';
    const second = '{"event":"select","provider":"p2","model":"bbb"}\n';
    assert.equal(first.length, second.length);
    writeFileSync(archive, first);
    const fixedTime = new Date("2026-01-01T00:00:00.000Z");
    utimesSync(archive, fixedTime, fixedTime);
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    assert.equal(loadArchiveSummaries([archive], SPEC, env, SETTLED).hits, 1);

    const replacement = join(root, "replacement");
    writeFileSync(replacement, second);
    utimesSync(replacement, fixedTime, fixedTime);
    const oldIno = statSync(archive, { bigint: true }).ino;
    renameSync(replacement, archive);
    const newIno = statSync(archive, { bigint: true }).ino;
    const after = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(after.hits, 0);
    assert.equal(after.rows[0]?.provider, "p2");
    assert.notEqual(oldIno, newIno);
  });
});

void test("archive changed in-place with same inode, size, and mtime invalidates via anchor hash", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const body = '{"event":"usage","pad":"' + "x".repeat(5000) + '"}\n';
    const first = '{"event":"select","provider":"aaa"}\n' + body;
    const second = '{"event":"select","provider":"bbb"}\n' + body;
    assert.equal(first.length, second.length);
    writeFileSync(archive, first);
    const fixedTime = new Date("2026-01-02T00:00:00.000Z");
    utimesSync(archive, fixedTime, fixedTime);
    const beforeIno = statSync(archive, { bigint: true }).ino;
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    assert.equal(loadArchiveSummaries([archive], SPEC, env, SETTLED).hits, 1);

    writeFileSync(archive, second);
    utimesSync(archive, fixedTime, fixedTime);
    const afterIno = statSync(archive, { bigint: true }).ino;
    assert.equal(afterIno, beforeIno);
    const after = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    assert.equal(after.hits, 0);
    assert.equal(after.rows[0]?.provider, "bbb");
  });
});

void test("strict_invalid handles invalid JSON, non-object rows, escaped NUL, NaN, and blank lines", () => {
  withSandbox((_root, ledgerDir, env) => {
    const cases: { name: string; content: string; invalid: boolean; lines: number }[] = [
      { name: "empty", content: "", invalid: false, lines: 0 },
      { name: "blank-lines", content: "   \n\t\n", invalid: false, lines: 2 },
      { name: "invalid-json", content: '{"event":"select"\n', invalid: true, lines: 1 },
      { name: "non-object", content: "[1,2]\n", invalid: true, lines: 1 },
      {
        name: "unterminated",
        content: '{"event":"select","provider":"p1"}',
        invalid: false,
        lines: 1,
      },
      {
        name: "escaped-nul",
        content: '{"event":"usage","k":"\\u0000"}\n',
        invalid: true,
        lines: 1,
      },
      {
        name: "nan",
        content: '{"event":"select","x":NaN}\n',
        invalid: true,
        lines: 1,
      },
      {
        name: "overflow",
        content: `{"event":"usage","n":${"9".repeat(400)}}\n`,
        invalid: true,
        lines: 1,
      },
      {
        name: "small-anchor",
        content: '{"event":"select","provider":"p1"}\n',
        invalid: false,
        lines: 1,
      },
    ];
    for (const tc of cases) {
      const archive = join(ledgerDir, `ledger.jsonl.archive-${tc.name}`);
      writeFileSync(archive, tc.content);
      const cold = loadArchiveSummary(archive, SPEC, env, SETTLED);
      assert.equal(cold.hit, false, tc.name);
      assert.equal(cold.summary.strict_invalid, tc.invalid, tc.name);
      assert.equal(cold.summary.line_count, tc.lines, tc.name);
      assert.equal(
        persistArchiveSummaries(cold.pending === undefined ? [] : [cold.pending], env, SETTLED),
        1,
      );
      const warm = loadArchiveSummary(archive, SPEC, env, SETTLED);
      assert.equal(warm.hit, true, tc.name);
      assert.equal(warm.summary.strict_invalid, tc.invalid, tc.name);
      assert.equal(warm.summary.line_count, tc.lines, tc.name);
      assert.deepEqual(warm.summary.rows, cold.summary.rows, tc.name);
    }
  });
});

void test("AO_LEDGER_CACHE=0 disables both reads and writes", () => {
  withSandbox((_root, ledgerDir, env) => {
    const archive = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    writeFileSync(archive, sampleArchive());
    const cold = loadArchiveSummaries([archive], SPEC, env, SETTLED);
    persistArchiveSummaries(cold.pending, env, SETTLED);
    const offEnv = { ...env, AO_LEDGER_CACHE: "0" };
    const loaded = loadArchiveSummaries([archive], SPEC, offEnv, SETTLED);
    assert.equal(loaded.hits, 0);
    assert.equal(loaded.pending.length, 0);
    assert.equal(persistArchiveSummaries(cold.pending, offEnv, SETTLED), 0);
  });
});

void test("differential test against direct entriesOf across multiple archives", () => {
  withSandbox((_root, ledgerDir, env) => {
    const a1 = join(ledgerDir, "ledger.jsonl.archive-0000000000000001");
    const a2 = join(ledgerDir, "ledger.jsonl.archive-0000000000000002");
    writeFileSync(a1, sampleArchive('{"event":"capacity","provider":"p9","step":"down"}\n'));
    writeFileSync(
      a2,
      [
        '{"event":"usage","pad":"hello"}',
        '{"event":"select","provider":"p3","weight":2.0}',
        '{"event":"report","id":"rep-2"}',
        '{"event":"select","nested":{"a":[1,2,3]},"ok":true}',
      ].join("\n") + "\n",
    );
    const direct = directRead(ledgerDir);
    const cold = loadArchiveSummaries([a1, a2], SPEC, env, SETTLED);
    assert.equal(cold.hits, 0);
    assert.equal(cold.misses, 2);
    assert.deepEqual(cold.rows, direct.rows);
    assert.deepEqual(cold.unranked, direct.unranked);
    assert.equal(cold.line_count, direct.line_count);
    assert.equal(cold.strict_invalid, direct.strict_invalid);
    assert.equal(cold.retained_chars, direct.retained_chars);
    assert.equal(persistArchiveSummaries(cold.pending, env, SETTLED), 2);
    const warm = loadArchiveSummaries([a1, a2], SPEC, env, SETTLED);
    assert.equal(warm.hits, 2);
    assert.equal(warm.misses, 0);
    assert.deepEqual(warm.rows, direct.rows);
    assert.deepEqual(warm.unranked, direct.unranked);
    assert.equal(warm.line_count, direct.line_count);
    assert.equal(warm.strict_invalid, direct.strict_invalid);
    assert.equal(warm.retained_chars, direct.retained_chars);
  });
});
