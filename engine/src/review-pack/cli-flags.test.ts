import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { runToolsCli } from "../tools-cli.ts";

type Finding = { rule: string; file?: string };
type Sieve = { pass: boolean; blockers: Finding[]; warnings: Finding[] };
type Lineage = { status: string; reason?: string; action?: string };

function change(path: string, added: string, context = "const original = 1;"): string {
  return [
    `diff --git a/${path} b/${path}`,
    `--- a/${path}`,
    `+++ b/${path}`,
    "@@ -1 +1,2 @@",
    ` ${context}`,
    `+${added}`,
    "",
  ].join("\n");
}

function harness(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-review-pack-flags-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const stdout = t.mock.method(console, "log", () => {});
  const stderr = t.mock.method(console, "error", () => {});
  let count = 0;
  const diff = (...changes: string[]) => {
    const path = join(root, `change-${count++}.diff`);
    writeFileSync(path, changes.join(""));
    return path;
  };
  const run = (...args: string[]) => {
    stdout.mock.resetCalls();
    stderr.mock.resetCalls();
    const status = runToolsCli("review-pack", args);
    return {
      status,
      stdout: stdout.mock.calls.map((call) => call.arguments.join(" ")).join("\n"),
      stderr: stderr.mock.calls.map((call) => call.arguments.join(" ")).join("\n"),
    };
  };
  const sieve = (...args: string[]) => {
    const result = run(...args, "--sieve-only", "--json");
    return { ...result, json: JSON.parse(result.stdout) as Sieve & { lineage?: Lineage } };
  };
  return { diff, run, sieve };
}

const rules = (findings: readonly Finding[]) => findings.map(({ rule }) => rule);

void test("review-pack --generated-globs exempts matching production files from sieve heuristics", (t) => {
  const { diff, sieve } = harness(t);
  const generated = diff(change("src/gen/out.ts", "debugger;"), change("dist/app.ts", "debugger;"));
  const plain = sieve("--diff", generated);
  assert.equal(plain.status, 1, plain.stderr);
  assert.deepEqual(plain.json.blockers.map(({ file }) => file).sort(), ["dist/app.ts", "src/gen/out.ts"]);
  const one = sieve("--diff", generated, "--generated-globs", "src/gen/**");
  assert.equal(one.status, 1, one.stderr);
  assert.deepEqual(
    one.json.blockers.map(({ file }) => file),
    ["dist/app.ts"],
  );
  const repeated = sieve(
    "--diff",
    generated,
    "--generated-globs",
    "src/gen/**",
    "--generated-globs",
    "dist/*.ts",
    "--generated-globs",
    "src/gen/**",
  );
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(repeated.json.blockers, []);
});

void test("review-pack --parity-pairs opts into the dual-engine smell per suffix pair", (t) => {
  const { diff, sieve } = harness(t);
  const dual = diff(
    change("src/engine.py", "def run(): return 2", "x = 1"),
    change("src/engine.ts", "export const run = () => 2;"),
  );
  assert.deepEqual(rules(sieve("--diff", dual).json.warnings), []);
  const single = sieve("--diff", dual, "--parity-pairs", ".py:.ts");
  assert.equal(single.status, 0, single.stderr);
  assert.deepEqual(rules(single.json.warnings), ["dual-engine-smell"]);
  const repeated = sieve(
    "--diff",
    dual,
    "--parity-pairs",
    ".rs:.swift",
    "--parity-pairs",
    " .pyi | .py : .mts,.ts ",
  );
  assert.equal(repeated.status, 0, repeated.stderr);
  assert.deepEqual(rules(repeated.json.warnings), ["dual-engine-smell"]);
  assert.match(JSON.stringify(repeated.json.warnings), /\.pyi,\.py and \.mts,\.ts/u);
  assert.deepEqual(
    rules(sieve("--diff", dual, "--parity-pairs", ".rs:.swift").json.warnings),
    [],
  );
});

void test("review-pack --concurrency-layers replaces the default layer keywords", (t) => {
  const { diff, sieve } = harness(t);
  const layered = diff(
    change("src/client.ts", "const r = redis.get(k); retry(backoff);"),
    change("src/cache.ts", "cache.set(k, v); mutex.lock();"),
  );
  assert.deepEqual(rules(sieve("--diff", layered).json.warnings), [
    "multi-layer-concurrency-smell",
  ]);
  const custom = sieve(
    "--diff",
    layered,
    "--concurrency-layers",
    "storage=redis, memcache",
    "--concurrency-layers",
    "retry=backoff",
  );
  assert.equal(custom.status, 0, custom.stderr);
  assert.deepEqual(rules(custom.json.warnings), ["multi-layer-concurrency-smell"]);
  assert.match(JSON.stringify(custom.json.warnings), /storage, retry/u);
  const single = sieve("--diff", layered, "--concurrency-layers", "storage=redis");
  assert.deepEqual(rules(single.json.warnings), []);
});

void test("review-pack rejects malformed sieve flags with exit 2 and the help action", (t) => {
  const { diff, run } = harness(t);
  const clean = diff(change("src/file.ts", "export const added = 2;"));
  const cases: [string, string, RegExp][] = [
    ["--generated-globs", "", /--generated-globs expects a repository-relative glob/u],
    ["--generated-globs", "   ", /--generated-globs expects/u],
    ["--generated-globs", "/abs/**", /--generated-globs expects/u],
    ["--generated-globs", "../up/**", /--generated-globs expects/u],
    ["--generated-globs", "./gen/**", /--generated-globs expects/u],
    ["--generated-globs", "gen//x", /--generated-globs expects/u],
    ["--generated-globs", "gen/", /--generated-globs expects/u],
    ["--generated-globs", "gen\\x", /--generated-globs expects/u],
    ["--generated-globs", "gen\u0000x", /--generated-globs expects/u],
    ["--generated-globs", " gen/**", /--generated-globs expects/u],
    ["--parity-pairs", "", /--parity-pairs expects LEFT:RIGHT/u],
    ["--parity-pairs", ".py", /--parity-pairs expects LEFT:RIGHT/u],
    ["--parity-pairs", ".py:", /--parity-pairs expects/u],
    ["--parity-pairs", ":.ts", /--parity-pairs expects/u],
    ["--parity-pairs", ".py:.ts:.rs", /--parity-pairs expects/u],
    ["--parity-pairs", ".py,:.ts", /--parity-pairs expects/u],
    ["--parity-pairs", ".py:src/.ts", /--parity-pairs expects/u],
    ["--parity-pairs", ".p y:.ts", /--parity-pairs expects/u],
    ["--parity-pairs", ".py:.PY", /--parity-pairs expects/u],
    ["--parity-pairs", ".py|.ts:.ts", /--parity-pairs expects/u],
    ["--concurrency-layers", "", /--concurrency-layers expects NAME=KEYWORD/u],
    ["--concurrency-layers", "cache", /--concurrency-layers expects/u],
    ["--concurrency-layers", "=ttl", /--concurrency-layers expects/u],
    ["--concurrency-layers", "cache=", /--concurrency-layers expects/u],
    ["--concurrency-layers", "cache= , ", /--concurrency-layers expects/u],
    ["--concurrency-layers", "9cache=ttl", /--concurrency-layers expects/u],
    ["--concurrency-layers", "ca che=ttl", /--concurrency-layers expects/u],
    ["--concurrency-layers", "cache=tt\u0007l", /--concurrency-layers expects/u],
  ];
  for (const [flag, value, message] of cases) {
    const result = run("--diff", clean, flag, value, "--sieve-only", "--json");
    assert.equal(result.status, 2, `${flag} ${JSON.stringify(value)}: ${result.stdout}`);
    assert.equal(result.stdout, "", `${flag} ${JSON.stringify(value)}`);
    assert.match(result.stderr, message, `${flag} ${JSON.stringify(value)}`);
    assert.match(result.stderr, /; action: see review-pack --help$/u);
  }
  const duplicate = run(
    "--diff",
    clean,
    "--concurrency-layers",
    "cache=ttl",
    "--concurrency-layers",
    "cache=etag",
  );
  assert.equal(duplicate.status, 2);
  assert.match(duplicate.stderr, /--concurrency-layers names each layer once \(repeated "cache"\)/u);
  const missingValue = run("--diff", clean, "--parity-pairs");
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, /action: see review-pack --help/u);
});

void test("review-pack validates lineage flags and degrades visibly without a Git range", (t) => {
  const { diff, run, sieve } = harness(t);
  const clean = diff(change("src/file.ts", "export const added = 2;"));
  const blocked = diff(change("src/file.ts", "debugger;"));
  assert.equal(sieve("--diff", clean).json.lineage, undefined);
  for (const args of [
    ["--pr", "7"],
    ["--repo", "owner/repo"],
    ["--state-db", "state.sqlite"],
    ["--linked-issue", "617"],
    ["--repo", "", "--pr", "7"],
    ["--repo", "owner/repo", "--pr", "7 8"],
    ["--repo", "owner/repo", "--pr", "7", "--linked-issue", ""],
    ["--repo", "owner/repo", "--pr", "7", "--state-db", ""],
  ]) {
    const result = run("--diff", clean, ...args, "--json");
    assert.equal(result.status, 2, args.join(" "));
    assert.match(result.stderr, /--repo|--pr|--linked-issue|--state-db/u, args.join(" "));
    assert.match(result.stderr, /; action: see review-pack --help$/u);
  }
  const lineageArgs = ["--repo", "owner/repo", "--pr", "7", "--linked-issue", "617"];
  const offline = sieve("--diff", clean, ...lineageArgs, "--state-db", "state.sqlite");
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(offline.json.pass, true);
  assert.equal(offline.json.lineage?.status, "unavailable");
  assert.match(offline.json.lineage?.reason ?? "", /Git range/u);
  assert.match(offline.json.lineage?.action ?? "", /--base SHA --head SHA/u);
  const stillBlocked = sieve("--diff", blocked, ...lineageArgs);
  assert.equal(stillBlocked.status, 1, stillBlocked.stderr);
  assert.equal(stillBlocked.json.lineage?.status, "unavailable");
  const full = run("--diff", clean, ...lineageArgs, "--json");
  assert.equal(full.status, 0, full.stderr);
  const parsed = JSON.parse(full.stdout) as { sieve: Sieve; pack: object; lineage: Lineage };
  assert.equal(parsed.sieve.pass, true);
  assert.equal(parsed.lineage.status, "unavailable");
  const text = run("--diff", clean, ...lineageArgs);
  assert.equal(text.status, 0, text.stderr);
  assert.match(text.stdout, /^Lineage unavailable: .*Git range.*; action: rerun with --base SHA --head SHA/mu);
});
