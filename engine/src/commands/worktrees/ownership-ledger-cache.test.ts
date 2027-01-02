import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture } from "./ownership-fixture.test.ts";
import { ledgerClaims } from "./ownership-ledger.ts";

const TWO_SECONDS_NS = 2_000_000_000n;
const config = { ok: true, assets: new Map() } as const;
const settledClock = (...paths: string[]): (() => bigint) => {
  let newest = 0n;
  for (const path of paths) {
    const st = statSync(path, { bigint: true });
    const latest = st.mtimeNs > st.ctimeNs ? st.mtimeNs : st.ctimeNs;
    if (latest > newest) newest = latest;
  }
  return () => newest + TWO_SECONDS_NS + 1n;
};
const row = (value: object) => JSON.stringify(value) + "\n";

function runCached(
  fx: ReturnType<typeof fixture>,
  env: Record<string, string | undefined>,
  nowNs: () => bigint,
) {
  let stats = { hits: -1, misses: -1 };
  const claims = ledgerClaims(fx.env.AGENT_ORCHESTRATION_ASSETS, "repo", config, {
    env,
    nowNs,
    onCacheResult: (next) => {
      stats = next;
    },
  });
  return { claims, stats };
}

function cacheDirOf(env: Record<string, string | undefined>) {
  return join(env.XDG_CACHE_HOME ?? "", "agent-orchestration", "ledger-summary");
}

function singleCacheFile(env: Record<string, string | undefined>): string {
  const dir = cacheDirOf(env);
  const names = readdirSync(dir);
  assert.equal(names.length, 1, `expected 1 cache file in ${dir}, got ${names.join(", ")}`);
  return join(dir, names[0] ?? "");
}

void test("ledger archive cache builds cold, hits warm without re-parsing, and uses private atomic files", (t) => {
  const fx = fixture(t);
  const cacheHome = join(fx.root, "xdg-cache");
  const env = { HOME: fx.root, XDG_CACHE_HOME: cacheHome };
  const archive = fx.ledger + ".archive-0000000000000001";
  writeFileSync(
    archive,
    row({ event: "usage", tokens: 999 }) +
      row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "r-disk", path: fx.repo }),
  );
  writeFileSync(fx.ledger, "");
  const nowNs = settledClock(archive);

  const cold = runCached(fx, env, nowNs);
  assert.deepEqual(cold.stats, { hits: 0, misses: 1 });
  assert.deepEqual(cold.claims, [{ owner_ref: "r-disk", state: "active", path: fx.repo }]);

  const dir = cacheDirOf(env);
  const cacheFile = singleCacheFile(env);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(cacheFile).mode & 0o777, 0o600);
  assert.equal(
    readdirSync(dir).some((name) => name.endsWith(".tmp")),
    false,
  );

  // Valid-keyed payload substitution proves the warm hit does not re-parse the archive body.
  const cached = JSON.parse(readFileSync(cacheFile, "utf8")) as {
    data: { entries: [number, Record<string, unknown>][] };
  };
  const firstEntry = cached.data.entries[0];
  assert.ok(firstEntry !== undefined);
  firstEntry[1].run_id = "r-from-cache";
  writeFileSync(cacheFile, JSON.stringify(cached) + "\n", { mode: 0o600 });

  const warm = runCached(fx, env, nowNs);
  assert.deepEqual(warm.stats, { hits: 1, misses: 0 });
  assert.deepEqual(warm.claims, [{ owner_ref: "r-from-cache", state: "active", path: fx.repo }]);
});

void test("ledger archive cache invalidates on replace, mutation, truncation, same-size anchor change, and version mismatch", (t) => {
  const fx = fixture(t);
  const cacheHome = join(fx.root, "xdg-cache");
  const env = { HOME: fx.root, XDG_CACHE_HOME: cacheHome };
  const archive = fx.ledger + ".archive-0000000000000001";
  const make = (runId: string) =>
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: runId, path: fx.repo });
  writeFileSync(archive, make("run-1111"));
  writeFileSync(fx.ledger, "");

  assert.deepEqual(runCached(fx, env, settledClock(archive)).stats, { hits: 0, misses: 1 });
  assert.deepEqual(runCached(fx, env, settledClock(archive)).stats, { hits: 1, misses: 0 });

  // Replace via rename (new inode).
  const replacement = archive + ".next";
  writeFileSync(replacement, make("run-2222"));
  renameSync(replacement, archive);
  const afterReplace = runCached(fx, env, settledClock(archive));
  assert.deepEqual(afterReplace.stats, { hits: 0, misses: 1 });
  assert.deepEqual(afterReplace.claims, [
    { owner_ref: "run-2222", state: "active", path: fx.repo },
  ]);

  // Same-size mutation in anchor bytes.
  writeFileSync(archive, make("run-3333"));
  const afterAnchor = runCached(fx, env, settledClock(archive));
  assert.deepEqual(afterAnchor.stats, { hits: 0, misses: 1 });
  assert.deepEqual(afterAnchor.claims, [{ owner_ref: "run-3333", state: "active", path: fx.repo }]);

  // Version mismatch invalidates cache.
  const cacheFile = singleCacheFile(env);
  const parsed = JSON.parse(readFileSync(cacheFile, "utf8")) as { version: string };
  parsed.version = "0".repeat(64);
  writeFileSync(cacheFile, JSON.stringify(parsed) + "\n", { mode: 0o600 });
  const afterVersion = runCached(fx, env, settledClock(archive));
  assert.deepEqual(afterVersion.stats, { hits: 0, misses: 1 });
  assert.deepEqual(afterVersion.claims, [
    { owner_ref: "run-3333", state: "active", path: fx.repo },
  ]);

  // Truncation invalidates cache and fails closed on partial JSON.
  writeFileSync(archive, '{"event":');
  assert.throws(
    () => runCached(fx, env, settledClock(archive)),
    (error: unknown) =>
      error instanceof Error && error.message.includes("archive-0000000000000001:1:"),
  );
});

void test("ledger archive cache falls back cleanly on corrupt, wrong-schema, symlink, shared, missing, or read-only cache", (t) => {
  const fx = fixture(t);
  const cacheHome = join(fx.root, "xdg-cache");
  const env = { HOME: fx.root, XDG_CACHE_HOME: cacheHome };
  const archive = fx.ledger + ".archive-0000000000000001";
  writeFileSync(
    archive,
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "r-safe", path: fx.repo }),
  );
  writeFileSync(fx.ledger, "");
  const expected = [{ owner_ref: "r-safe", state: "active", path: fx.repo }];
  const nowNs = settledClock(archive);

  // Build valid cache file first.
  assert.deepEqual(runCached(fx, env, nowNs).stats, { hits: 0, misses: 1 });
  const cacheFile = singleCacheFile(env);
  const valid = JSON.parse(readFileSync(cacheFile, "utf8")) as {
    key: unknown;
    version: string;
  };

  for (const [label, body] of [
    ["corrupt json", "{not json"],
    [
      "bad schema",
      JSON.stringify({ ...valid, data: { lineCount: "bad", entries: [], error: null } }),
    ],
    [
      "unexpected event",
      JSON.stringify({
        ...valid,
        data: { lineCount: 1, entries: [[1, { event: "usage" }]], error: null },
      }),
    ],
    [
      "cached error",
      JSON.stringify({
        ...valid,
        data: { lineCount: 1, entries: [], error: { number: 1, message: "bad" } },
      }),
    ],
  ] as const) {
    writeFileSync(cacheFile, body, { mode: 0o600 });
    const res = runCached(fx, env, nowNs);
    assert.deepEqual(res.stats, { hits: 0, misses: 1 }, label);
    assert.deepEqual(res.claims, expected, label);
  }

  // Group/world-writable cache file rejected.
  chmodSync(cacheFile, 0o666);
  const shared = runCached(fx, env, nowNs);
  assert.deepEqual(shared.stats, { hits: 0, misses: 1 });
  assert.deepEqual(shared.claims, expected);

  // Symlink cache file rejected.
  rmSync(cacheFile);
  const outside = join(fx.root, "outside.json");
  writeFileSync(outside, "{}");
  symlinkSync(outside, cacheFile);
  const linked = runCached(fx, env, nowNs);
  assert.deepEqual(linked.stats, { hits: 0, misses: 1 });
  assert.deepEqual(linked.claims, expected);

  // Missing HOME and XDG_CACHE_HOME.
  const noEnv = runCached(fx, { HOME: undefined, XDG_CACHE_HOME: undefined }, nowNs);
  assert.deepEqual(noEnv.stats, { hits: 0, misses: 1 });
  assert.deepEqual(noEnv.claims, expected);

  // Read-only cache dir.
  const ro = join(fx.root, "ro-cache");
  mkdirSync(ro, { mode: 0o555 });
  try {
    if (process.getuid?.() !== 0) {
      const roRes = runCached(fx, { HOME: fx.root, XDG_CACHE_HOME: ro }, nowNs);
      assert.deepEqual(roRes.stats, { hits: 0, misses: 1 });
      assert.deepEqual(roRes.claims, expected);
    }
  } finally {
    chmodSync(ro, 0o755);
  }

  // AO_LEDGER_CACHE=0 bypasses reads and writes.
  const freshCache = join(fx.root, "disabled-cache");
  const disabled = runCached(
    fx,
    { HOME: fx.root, XDG_CACHE_HOME: freshCache, AO_LEDGER_CACHE: "0" },
    nowNs,
  );
  assert.deepEqual(disabled.stats, { hits: 0, misses: 1 });
  assert.deepEqual(disabled.claims, expected);
  assert.equal(existsSync(freshCache), false);
});

void test("active ledger.jsonl is never cached and malformed archives/active lines fail closed without persisting", (t) => {
  const fx = fixture(t);
  const cacheHome = join(fx.root, "xdg-cache");
  const env = { HOME: fx.root, XDG_CACHE_HOME: cacheHome };
  const archive = fx.ledger + ".archive-0000000000000001";
  writeFileSync(
    archive,
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "r-arch", path: fx.repo }),
  );
  writeFileSync(fx.ledger, "");
  const nowNs = settledClock(archive);

  assert.deepEqual(runCached(fx, env, nowNs).stats, { hits: 0, misses: 1 });

  // Append to active ledger.jsonl: archive hits warm, active row appears immediately.
  writeFileSync(
    fx.ledger,
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "r-live", branch: "topic" }),
  );
  const warm = runCached(fx, env, nowNs);
  assert.deepEqual(warm.stats, { hits: 1, misses: 0 });
  assert.deepEqual(warm.claims, [
    { owner_ref: "r-arch", state: "active", path: fx.repo },
    { owner_ref: "r-live", state: "active", branch: "refs/heads/topic" },
  ]);

  // Malformed active ledger fails closed and does not persist new archive caches.
  const archive2 = fx.ledger + ".archive-0000000000000002";
  writeFileSync(
    archive2,
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "r-arch2", path: fx.repo }),
  );
  writeFileSync(fx.ledger, '{"event":');
  const dir = cacheDirOf(env);
  const beforeCount = readdirSync(dir).length;
  assert.throws(() => runCached(fx, env, settledClock(archive, archive2)));
  assert.equal(readdirSync(dir).length, beforeCount);

  // Malformed archive rows fail closed and never write a cache file.
  const badCache = join(fx.root, "bad-cache");
  const badEnv = { HOME: fx.root, XDG_CACHE_HOME: badCache };
  writeFileSync(fx.ledger, "");
  for (const content of ['{"event":', '{"event":"usage", broken\n', "[1,2,3]\n", '{"foo":1}\n']) {
    writeFileSync(archive2, content);
    assert.throws(() => runCached(fx, badEnv, settledClock(archive, archive2)));
    assert.equal(existsSync(badCache), false);
  }
});

void test("cached ledgerClaims matches uncached output identically across multiple segments", (t) => {
  const fx = fixture(t);
  const cacheHome = join(fx.root, "xdg-cache");
  const env = { HOME: fx.root, XDG_CACHE_HOME: cacheHome };
  const a1 = fx.ledger + ".archive-0000000000000001";
  const a2 = fx.ledger + ".archive-0000000000000002";
  writeFileSync(
    a1,
    "\n" +
      row({ event: "usage", payload: "x".repeat(5000) }) +
      row({
        event: "select-receipt",
        repo: "repo",
        run_id: "sel-1",
        worker_run: "w-1",
        path: fx.repo,
        extra: "blob",
      }) +
      row({
        event: "dispatch-check",
        result: "rejected",
        repo: "repo",
        run_id: "nope",
        path: fx.repo,
      }) +
      row({ event: "dispatch-check", result: "ok", repo: "repo", branch: "unnamed-a1" }) +
      row({
        event: "review-cap",
        repo: "repo",
        worker_run: "rev-1",
        ref: "#9",
        head: "a".repeat(40),
        branch: "rev",
      }) +
      "  \r\n",
  );
  writeFileSync(
    a2,
    row({ event: "complete", repo: "repo", run_id: "w-1", outcome: "ok" }) +
      row({ event: "dispatch-check", result: "ok", repo: "repo", branch: "unnamed-a2" }) +
      row({
        event: "review-round",
        repo: "repo",
        run_id: "rev-1",
        ref: "#9",
        head: "a".repeat(40),
      }),
  );
  writeFileSync(
    fx.ledger,
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "live-1", path: fx.repo }),
  );
  const nowNs = settledClock(a1, a2);
  const uncached = runCached(fx, { ...env, AO_LEDGER_CACHE: "0" }, nowNs);
  const cold = runCached(fx, env, nowNs);
  const warm = runCached(fx, env, nowNs);
  assert.deepEqual(uncached.stats, { hits: 0, misses: 2 });
  assert.deepEqual(cold.stats, { hits: 0, misses: 2 });
  assert.deepEqual(warm.stats, { hits: 2, misses: 0 });
  assert.deepEqual(cold.claims, uncached.claims);
  assert.deepEqual(warm.claims, uncached.claims);
});

void test("R2: non-finite numbers in archive rows are never persisted to cache", (t) => {
  const fx = fixture(t);
  const cacheHome = join(fx.root, "xdg-cache");
  const env = { HOME: fx.root, XDG_CACHE_HOME: cacheHome };
  const archive = fx.ledger + ".archive-0000000000000001";

  // (a) ref_identity.item_id: 1e400 must not turn into null on a warm hit.
  writeFileSync(
    archive,
    '{"event":"select","role":"reviewer","repo":"repo","branch":"foo","run_id":"r","head":"h","ref":"A","ref_identity":{"kind":"pr","item_id":1e400}}\n',
  );
  writeFileSync(
    fx.ledger,
    '{"event":"review-round","repo":"repo","head":"h","ref":"A","ref_identity":{"kind":"pr","item_id":42}}\n',
  );
  const nowNs = settledClock(archive);
  const expected = [{ owner_ref: "r", state: "active", branch: "refs/heads/foo" }];
  const uncached = runCached(fx, { ...env, AO_LEDGER_CACHE: "0" }, nowNs);
  const cold = runCached(fx, env, nowNs);
  const second = runCached(fx, env, nowNs);
  assert.deepEqual(uncached.claims, expected);
  assert.deepEqual(cold.claims, expected);
  assert.deepEqual(second.claims, expected);
  assert.deepEqual(second.stats, { hits: 0, misses: 1 });
  assert.equal(existsSync(cacheDirOf(env)), false);

  // (b) path: 1e400 + worktree_path: "/tmp" must keep rejecting on both reads.
  writeFileSync(
    archive,
    '{"event":"dispatch-check","result":"ok","repo":"repo","run_id":"r","path":1e400,"worktree_path":"/tmp"}\n',
  );
  writeFileSync(fx.ledger, "");
  const nowNs2 = settledClock(archive);
  assert.throws(
    () => runCached(fx, env, nowNs2),
    (e: unknown) => e instanceof Error && e.message.includes("invalid ownership path"),
  );
  assert.throws(
    () => runCached(fx, env, nowNs2),
    (e: unknown) => e instanceof Error && e.message.includes("invalid ownership path"),
  );
  assert.equal(existsSync(cacheDirOf(env)), false);
});

void test("R3: invalid ownership locators fail closed without persisting any cache files", (t) => {
  const fx = fixture(t);
  const cacheHome = join(fx.root, "xdg-cache");
  const env = { HOME: fx.root, XDG_CACHE_HOME: cacheHome };
  const archive = fx.ledger + ".archive-0000000000000001";

  // (a) Invalid branch in archive.
  writeFileSync(
    archive,
    row({ event: "select", repo: "repo", run_id: "r-bad", branch: "bad branch" }),
  );
  writeFileSync(fx.ledger, "");
  assert.throws(
    () => runCached(fx, env, settledClock(archive)),
    (e: unknown) => e instanceof Error && e.message.includes("invalid ownership branch"),
  );
  assert.equal(existsSync(cacheDirOf(env)), false);

  // (b) Valid archive + invalid branch in active ledger.jsonl.
  writeFileSync(
    archive,
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "r-good", path: fx.repo }),
  );
  writeFileSync(
    fx.ledger,
    row({ event: "select", repo: "repo", run_id: "r-live-bad", branch: "bad branch" }),
  );
  assert.throws(
    () => runCached(fx, env, settledClock(archive)),
    (e: unknown) => e instanceof Error && e.message.includes("invalid ownership branch"),
  );
  assert.equal(existsSync(cacheDirOf(env)), false);
});

void test("R4: pre-existing world-writable or symlink cache directory is bypassed without writes or hits", (t) => {
  const fx = fixture(t);
  const archive = fx.ledger + ".archive-0000000000000001";
  writeFileSync(
    archive,
    row({ event: "dispatch-check", result: "ok", repo: "repo", run_id: "r-dir", path: fx.repo }),
  );
  writeFileSync(fx.ledger, "");
  const expected = [{ owner_ref: "r-dir", state: "active", path: fx.repo }];
  const nowNs = settledClock(archive);

  // (a) Pre-existing 0777 ledger-summary directory.
  const openXdg = join(fx.root, "open-xdg");
  const openDir = join(openXdg, "agent-orchestration", "ledger-summary");
  mkdirSync(openDir, { recursive: true, mode: 0o700 });
  chmodSync(openDir, 0o777);
  const openEnv = { HOME: fx.root, XDG_CACHE_HOME: openXdg };
  const openFirst = runCached(fx, openEnv, nowNs);
  const openSecond = runCached(fx, openEnv, nowNs);
  assert.deepEqual(openFirst.claims, expected);
  assert.deepEqual(openSecond.claims, expected);
  assert.deepEqual(openFirst.stats, { hits: 0, misses: 1 });
  assert.deepEqual(openSecond.stats, { hits: 0, misses: 1 });
  assert.deepEqual(readdirSync(openDir), []);

  // (b) Pre-existing symlink ledger-summary directory.
  const linkXdg = join(fx.root, "link-xdg");
  const linkParent = join(linkXdg, "agent-orchestration");
  const realTarget = join(fx.root, "real-target");
  mkdirSync(linkParent, { recursive: true, mode: 0o700 });
  mkdirSync(realTarget, { recursive: true, mode: 0o700 });
  symlinkSync(realTarget, join(linkParent, "ledger-summary"));
  const linkEnv = { HOME: fx.root, XDG_CACHE_HOME: linkXdg };
  const linkFirst = runCached(fx, linkEnv, nowNs);
  const linkSecond = runCached(fx, linkEnv, nowNs);
  assert.deepEqual(linkFirst.claims, expected);
  assert.deepEqual(linkSecond.claims, expected);
  assert.deepEqual(linkFirst.stats, { hits: 0, misses: 1 });
  assert.deepEqual(linkSecond.stats, { hits: 0, misses: 1 });
  assert.deepEqual(readdirSync(realTarget), []);
});
