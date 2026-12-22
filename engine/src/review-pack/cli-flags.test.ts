import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import type { TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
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
  const { diff, run, sieve } = harness(t);
  const generated = diff(change("src/gen/out.ts", "debugger;"), change("dist/app.ts", "debugger;"));
  const plain = sieve("--diff", generated);
  assert.equal(plain.status, 1, plain.stderr);
  assert.deepEqual(
    new Set(plain.json.blockers.map(({ file }) => file)),
    new Set(["dist/app.ts", "src/gen/out.ts"]),
  );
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
  // The matcher implements only "*", "**" and "?"; a bracket range would match literally.
  const numbered = diff(change("gen/out7.ts", "debugger;"));
  const range = run("--diff", numbered, "--generated-globs", "gen/out[0-9].ts", "--json");
  assert.equal(range.status, 2, range.stdout);
  assert.match(range.stderr, pythonRegex(String.raw`--generated-globs expects`));
  for (const glob of ["gen/out?.ts", "**/out?.ts", "gen/*", "gen/**"])
    assert.equal(sieve("--diff", numbered, "--generated-globs", glob).status, 0, glob);
  // Other characters are literal in the matcher and occur in real paths, so they stay accepted.
  const literal = [
    ["packages/@acme/generated/**", "packages/@acme/generated/out.ts"],
    ["app/(marketing)/generated/**", "app/(marketing)/generated/out.ts"],
    ["lib/c++/gen/a!b|c#%.ts", "lib/c++/gen/a!b|c#%.ts"],
  ];
  for (const [glob = "", path = ""] of literal) {
    const blocked = diff(change(path, "debugger;"));
    assert.equal(sieve("--diff", blocked).status, 1, path);
    const kept = sieve("--diff", blocked, "--generated-globs", glob);
    assert.equal(kept.status, 0, `${glob}: ${kept.stderr}`);
    assert.deepEqual(kept.json.blockers, [], glob);
  }
});

void test("review-pack --parity-pairs opts into the dual-engine smell per suffix pair", (t) => {
  const { diff, run, sieve } = harness(t);
  const dual = diff(
    change("src/engine.py", "def run(): return 2", "x = 1"),
    change("src/engine.ts", "export const run = () => 2;"),
  );
  assert.deepEqual(rules(sieve("--diff", dual).json.warnings), []);
  const single = sieve("--diff", dual, "--parity-pairs", ".py:.ts");
  assert.equal(single.status, 0, single.stderr);
  assert.deepEqual(rules(single.json.warnings), ["dual-engine-smell"]);
  // Suffixes match literally, so an escaped or glob-like suffix would never fire: reject it.
  const escaped = run("--diff", dual, "--parity-pairs", String.raw`.py:\.ts`, "--json");
  assert.equal(escaped.status, 2, escaped.stdout);
  assert.match(escaped.stderr, pythonRegex(String.raw`--parity-pairs expects`));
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
  assert.match(
    JSON.stringify(repeated.json.warnings),
    pythonRegex(String.raw`\.pyi,\.py and \.mts,\.ts`),
  );
  assert.deepEqual(rules(sieve("--diff", dual, "--parity-pairs", ".rs:.swift").json.warnings), []);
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
  assert.match(JSON.stringify(custom.json.warnings), pythonRegex(String.raw`storage, retry`));
  const single = sieve("--diff", layered, "--concurrency-layers", "storage=redis");
  assert.deepEqual(rules(single.json.warnings), []);
});

void test("review-pack rejects malformed sieve flags with exit 2 and the help action", (t) => {
  const { diff, run } = harness(t);
  const clean = diff(change("src/file.ts", "export const added = 2;"));
  const cases: [string, string, RegExp][] = [
    [
      "--generated-globs",
      "",
      pythonRegex(String.raw`--generated-globs expects a repository-relative glob`),
    ],
    ["--generated-globs", "   ", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "/abs/**", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "../up/**", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "./gen/**", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "gen//x", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "gen/", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "gen\\x", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "gen\u0000x", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", " gen/**", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "C:/gen/**", pythonRegex(String.raw`--generated-globs expects`)],
    ["--generated-globs", "gen/a:b", pythonRegex(String.raw`--generated-globs expects`)],
    // Syntax another glob dialect reads differently, which the matcher would take literally.
    ...[
      "gen/out[0-9].ts",
      "gen/a]b.ts",
      "{a,b}",
      "gen/a}b.ts",
      "!gen/**",
      "gen/+(a|b).ts",
      "gen/@(a|b).ts",
      "gen/?(a).ts",
      "gen/*(a).ts",
      "gen/!(a).ts",
      String.raw`a\*b`,
    ].map((glob): [string, string, RegExp] => [
      "--generated-globs",
      glob,
      pythonRegex(String.raw`--generated-globs expects`),
    ]),
    ["--parity-pairs", "", pythonRegex(String.raw`--parity-pairs expects LEFT:RIGHT`)],
    ["--parity-pairs", ".py", pythonRegex(String.raw`--parity-pairs expects LEFT:RIGHT`)],
    ["--parity-pairs", ".py:", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ":.ts", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ".py:.ts:.rs", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ".py,:.ts", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ".py:src/.ts", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ".p y:.ts", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ".py:.PY", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ".py|.ts:.ts", pythonRegex(String.raw`--parity-pairs expects`)],
    ...[String.raw`\.ts`, "*.ts", ".t?", "[.]ts", ".ts]"].map(
      (suffix): [string, string, RegExp] => [
        "--parity-pairs",
        `.py:${suffix}`,
        pythonRegex(String.raw`--parity-pairs expects`),
      ],
    ),
    [
      "--concurrency-layers",
      "",
      pythonRegex(String.raw`--concurrency-layers expects NAME=KEYWORD`),
    ],
    ["--concurrency-layers", "cache", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "=ttl", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "cache=", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "cache= , ", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "9cache=ttl", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "ca che=ttl", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "cache\n=ttl", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--generated-globs", "gen/**\n", pythonRegex(String.raw`--generated-globs expects`)],
    ["--parity-pairs", ".py:.ts\n", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--parity-pairs", ".py\t:.ts", pythonRegex(String.raw`--parity-pairs expects`)],
    ["--concurrency-layers", "a=foo\t", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "a=foo\n", pythonRegex(String.raw`--concurrency-layers expects`)],
    ["--concurrency-layers", "a=\rfoo", pythonRegex(String.raw`--concurrency-layers expects`)],
    [
      "--concurrency-layers",
      "cache=tt\u0007l",
      pythonRegex(String.raw`--concurrency-layers expects`),
    ],
  ];
  for (const [flag, value, message] of cases) {
    const result = run("--diff", clean, flag, value, "--sieve-only", "--json");
    assert.equal(result.status, 2, `${flag} ${JSON.stringify(value)}: ${result.stdout}`);
    assert.equal(result.stdout, "", `${flag} ${JSON.stringify(value)}`);
    assert.match(result.stderr, message, `${flag} ${JSON.stringify(value)}`);
    assert.match(result.stderr, pythonRegex(String.raw`; action: see review-pack --help$`));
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
  assert.match(
    duplicate.stderr,
    pythonRegex(String.raw`--concurrency-layers names each layer once \(repeated "cache"\)`),
  );
  const missingValue = run("--diff", clean, "--parity-pairs");
  assert.equal(missingValue.status, 2);
  assert.match(missingValue.stderr, pythonRegex(String.raw`action: see review-pack --help`));
});

void test("review-pack rejects C0, C1 and Unicode line separators in every sieve flag form", (t) => {
  const { diff, run } = harness(t);
  const clean = diff(change("src/a.ts", "export const value = 1;"));
  const values = [
    ["--generated-globs", (char: string) => `ab${char}.ts`],
    ["--parity-pairs", (char: string) => `.py:.ts${char}`],
    ["--concurrency-layers", (char: string) => `db=lock${char}`],
  ] as const;
  for (const char of ["\u0000", "\u001b", "\u007f", "\u0085", "\u2028", "\u2029"]) {
    for (const [flag, value] of values) {
      for (const args of [[`${flag}=${value(char)}`], [flag, value(char)]]) {
        const label = JSON.stringify(args);
        const result = run("--diff", clean, ...args, "--sieve-only", "--json");
        assert.equal(result.status, 2, `${label}: ${result.stdout}`);
        assert.equal(result.stdout, "", label);
        assert.match(result.stderr, pythonRegex(`${flag} expects`), label);
        assert.match(result.stderr, pythonRegex(String.raw`; action: see review-pack --help$`));
      }
    }
  }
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
    assert.match(
      result.stderr,
      pythonRegex(String.raw`--repo|--pr|--linked-issue|--state-db`),
      args.join(" "),
    );
    assert.match(result.stderr, pythonRegex(String.raw`; action: see review-pack --help$`));
  }
  const lineageArgs = ["--repo", "owner/repo", "--pr", "7", "--linked-issue", "617"];
  const offline = sieve("--diff", clean, ...lineageArgs, "--state-db", "state.sqlite");
  assert.equal(offline.status, 0, offline.stderr);
  assert.equal(offline.json.pass, true);
  assert.equal(offline.json.lineage?.status, "unavailable");
  assert.match(offline.json.lineage.reason ?? "", pythonRegex(String.raw`Git range`));
  assert.match(offline.json.lineage.action ?? "", pythonRegex(String.raw`--base SHA --head SHA`));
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
  assert.match(
    text.stdout,
    pythonRegex(
      String.raw`^Lineage unavailable: .*Git range.*; action: rerun with --base SHA --head SHA`,
      "m",
    ),
  );
});

void test("review-pack checks every occurrence of the lineage flags", (t) => {
  const { diff, run } = harness(t);
  const clean = diff(change("src/file.ts", "export const added = 2;"));
  const pack = (...args: string[]) => run("--diff", clean, "--sieve-only", "--json", ...args);
  const rejected = (result: ReturnType<typeof run>, label: string) => {
    assert.equal(result.status, 2, `${label}: ${result.stdout}`);
    assert.equal(result.stdout, "", label);
    assert.match(result.stderr, pythonRegex(String.raw`; action: see review-pack --help$`), label);
  };
  rejected(pack("--pr", "42", "--repo=\u2028", "--repo=org/repo"), "reported repro");
  const valid = {
    "--repo": "org/repo",
    "--pr": "42",
    "--state-db": "state.db",
    "--linked-issue": "617",
  };
  for (const [flag, good] of Object.entries(valid)) {
    const others = [
      ["--repo", "org/repo"],
      ["--pr", "42"],
    ].flatMap((pair) => (pair[0] === flag ? [] : pair));
    for (const bad of ["\u2028", ""]) {
      for (const args of [
        [`${flag}=${bad}`, `${flag}=${good}`],
        [flag, bad, flag, good],
      ])
        rejected(pack(...others, ...args), JSON.stringify(args));
    }
    const repeated = pack(...others, flag, good, flag, good);
    if (flag === "--linked-issue") assert.equal(repeated.status, 0, repeated.stderr);
    else {
      rejected(repeated, `${flag} twice`);
      assert.match(repeated.stderr, pythonRegex(`${flag} takes one value`));
    }
  }
});
