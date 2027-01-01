import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { settledClock, watchReads } from "../../tooling/parity/ledger-read-watch.ts";
import {
  clearArchiveMemo,
  loadArchiveSummaries,
  loadGovernanceArchives,
  withArchiveMemo,
  type LedgerSummarySpec,
} from "./ledger-cache.ts";

const spec: LedgerSummarySpec = { strict: true, keptEvents: ["select"], unrankedEvents: [] };
const row = (run: string) => `${JSON.stringify({ event: "select", run_id: run })}\n`;
const padding = `${JSON.stringify({ event: "usage", n: 1 })}\n`.repeat(2_000);
const ANCHORS = 2 * 4096;
type Env = Record<string, string>;

const profiles = {
  select: (path: string, env: Env) => {
    const batch = loadArchiveSummaries([path], spec, env);
    return { runs: batch.rows.map((r) => r.run_id), saves: batch.pending.length };
  },
  governance: (path: string, env: Env) => {
    const batch = loadGovernanceArchives([path], env);
    return { runs: batch.entries.map(([, r]) => r.run_id), saves: batch.pending.length };
  },
};

for (const [name, load] of Object.entries(profiles)) {
  const check = (title: string, run: (at: { dir: string; path: string; env: Env }) => void) =>
    void test(`${name} archive memo: ${title}`, () => {
      const dir = mkdtempSync(join(tmpdir(), "archive-memo-"));
      try {
        const path = join(dir, "ledger.jsonl.archive-0000000000000001");
        writeFileSync(path, padding + row("a"));
        run({ dir, path, env: { XDG_CACHE_HOME: join(dir, "cache") } });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    });
  /** The rows of one load, and whether it read the archive or only its anchors. */
  const loaded = (path: string, env: Env) => {
    let bytes = 0;
    const result = watchReads(
      path,
      (n) => {
        bytes += n;
      },
      () => load(path, env),
    );
    return { ...result, parsed: bytes > ANCHORS };
  };
  const first = { runs: ["a"], saves: 1, parsed: true };

  check("a second load in one scope parses nothing and keeps the pending save", ({ path, env }) => {
    settledClock(() =>
      withArchiveMemo(() => {
        assert.deepEqual(loaded(path, env), first);
        assert.deepEqual(loaded(path, env), { ...first, parsed: false });
      }),
    );
  });

  check("a replaced or rewritten archive is read again", ({ dir, path, env }) => {
    settledClock(() =>
      withArchiveMemo(() => {
        loaded(path, env);
        writeFileSync(join(dir, "next"), padding + row("b"));
        renameSync(join(dir, "next"), path);
        assert.deepEqual(loaded(path, env), { ...first, runs: ["b"] });
        writeFileSync(path, padding + row("c"));
        assert.deepEqual(loaded(path, env), { ...first, runs: ["c"] });
      }),
    );
  });

  check("nothing outlives the outer scope, even one that throws", ({ path, env }) => {
    settledClock(() => {
      withArchiveMemo(() => {
        withArchiveMemo(() => loaded(path, env));
        assert.equal(loaded(path, env).parsed, false);
      });
      assert.deepEqual(loaded(path, env), first);
      assert.throws(() =>
        withArchiveMemo(() => {
          loaded(path, env);
          throw new Error("stop");
        }),
      );
      withArchiveMemo(() => assert.deepEqual(loaded(path, env), first));
    });
  });

  check("clearArchiveMemo drops held entries without closing the outer scope", ({ path, env }) => {
    settledClock(() =>
      withArchiveMemo(() => {
        assert.deepEqual(loaded(path, env), first);
        clearArchiveMemo();
        assert.deepEqual(loaded(path, env), first);
        assert.deepEqual(loaded(path, env), { ...first, parsed: false });
      }),
    );
  });

  check("another cache folder, a disabled cache and a fresh archive share nothing", (at) => {
    const { dir, path, env } = at;
    withArchiveMemo(() => {
      settledClock(() => loaded(path, env));
      settledClock(() =>
        assert.deepEqual(loaded(path, { XDG_CACHE_HOME: join(dir, "other") }), first),
      );
      const off = { ...env, AO_LEDGER_CACHE: "0" };
      const unsaved = { ...first, saves: 0 };
      settledClock(() => assert.deepEqual(loaded(path, off), unsaved));
      assert.deepEqual(loaded(path, env), name === "select" ? first : unsaved);
    });
  });
}
