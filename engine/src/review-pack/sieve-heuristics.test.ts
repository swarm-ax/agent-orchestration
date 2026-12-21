import assert from "node:assert/strict";
import { test } from "node:test";

import { runReviewSieve, type ReviewFile, type ReviewLine } from "./entry.ts";

const scope = { base: "dfb8e275", head: "b51d27c" };

function added(line: number, text: string): ReviewLine {
  return { kind: "add", line, text };
}

function changed(path: string, ...lines: ReviewLine[]): ReviewFile {
  return { path, hunks: [{ header: "@@ -1 +1 @@", lines }] };
}

void test("sieve excludes lockfiles and generated files from size-budget and heuristics", () => {
  const manyLines = Array.from({ length: 10 }, (_, index) => added(index + 1, `x${index}`));
  const result = runReviewSieve({
    ...scope,
    sizeBudgetLoc: 3,
    generatedGlobs: ["src/gen/**"],
    parityPairs: [[".py", ".ts"]],
    files: [
      changed("Cargo.lock", ...manyLines),
      changed("gradle.lockfile", ...manyLines),
      changed("pnpm-lock.yaml", ...manyLines),
      changed("go.sum", ...manyLines),
      changed("proto/api.pb.ts", ...manyLines),
      changed("src/types.generated.ts", ...manyLines),
      changed("dist/app.min.js", ...manyLines),
      changed("src/view.snap", ...manyLines),
      changed("src/gen/client.py", ...manyLines),
      changed("src/worker.ts", added(1, "export const ok = true;")),
    ],
  });
  assert.equal(result.pass, true);
  assert.deepEqual(result.warnings, []);
});

void test("sieve strips SQL -- comments and preserves Rust lifetimes during concurrency checks", () => {
  const sqlComments = runReviewSieve({
    ...scope,
    files: [
      changed(
        "db/query.sql",
        added(1, "SELECT 1; -- cache singleflight AbortController"),
        added(2, "SELECT 'cache lock cancel' AS label;"),
      ),
    ],
  });
  assert.deepEqual(sqlComments.warnings, []);

  const rustLifetimes = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/lib.rs",
        added(1, "pub fn take<'a>(cache: &'a Cache, lock: &'a Mutex<u8>) -> &'a u8 { todo!() }"),
      ),
    ],
  });
  assert.deepEqual(
    rustLifetimes.warnings.map(({ rule }) => rule),
    ["multi-layer-concurrency-smell"],
  );
});

void test("sieve strips multiline Python docstrings and SQL block comments (F2)", () => {
  const pyDocstring = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/service.py",
        added(1, '"""'),
        added(2, "cache mutex AbortController"),
        added(3, '"""'),
      ),
    ],
  });
  assert.deepEqual(pyDocstring.warnings, []);

  const sqlBlock = runReviewSieve({
    ...scope,
    files: [
      changed(
        "db/query.sql",
        added(1, "/* cache mutex"),
        added(2, "   AbortController */"),
        added(3, "SELECT 1;"),
      ),
    ],
  });
  assert.deepEqual(sqlBlock.warnings, []);
});

void test("sieve handles JS/TS regex literals containing backticks (F7)", () => {
  const result = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/parser.ts",
        added(1, "const delim = /`/;"),
        added(2, "cache.get(key);"),
        added(3, "const controller = new AbortController();"),
      ),
    ],
  });
  assert.deepEqual(
    result.warnings.map(({ rule }) => rule),
    ["multi-layer-concurrency-smell"],
  );
});

void test("sieve ignores generated vector fixtures for dual-engine smell (F4)", () => {
  const result = runReviewSieve({
    ...scope,
    parityPairs: [[".py", ".ts"]],
    generatedGlobs: ["generated/**"],
    files: [
      changed("src/engine.py", added(1, "def run(): return 1")),
      changed("src/engine.ts", added(1, "export const run = () => 1;")),
      { path: "generated/vectors.json" },
    ],
  });
  assert.deepEqual(
    result.warnings.map(({ rule }) => rule),
    ["dual-engine-smell"],
  );
});

void test("sieve supports custom concurrencyLayers keyword overrides", () => {
  const custom = runReviewSieve({
    ...scope,
    concurrencyLayers: {
      storage: ["redis", "memcache"],
      retry: ["backoff"],
    },
    files: [
      changed("src/client.ts", added(1, "const r = redis.get(k);"), added(2, "retry(backoff);")),
    ],
  });
  assert.deepEqual(
    custom.warnings.map(({ rule }) => rule),
    ["multi-layer-concurrency-smell"],
  );
});

void test("sieve treats an isolated closing docstring delimiter in context as closing (F8)", () => {
  const result = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/worker.py",
        { kind: "context", line: 1, text: '"""' },
        added(2, "with mutex:"),
        added(3, "    cache.set(k, v)"),
      ),
    ],
  });
  assert.deepEqual(
    result.warnings.map(({ rule }) => rule),
    ["multi-layer-concurrency-smell"],
  );

  for (const opener of [
    'message = """',
    'message = r"""',
    'return {"query": r"""',
    'return {r"""',
  ]) {
    const followedByNewString = runReviewSieve({
      ...scope,
      files: [
        changed(
          "src/worker.py",
          { kind: "context", line: 1, text: '"""' },
          added(2, "with mutex:"),
          added(3, "    cache.set(k, v)"),
          added(4, opener),
        ),
      ],
    });
    assert.deepEqual(
      followedByNewString.warnings.map(({ rule }) => rule),
      ["multi-layer-concurrency-smell"],
      opener,
    );
  }

  const betweenTwoDocstrings = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/worker.py",
        { kind: "context", line: 1, text: '"""' },
        added(2, "with mutex:"),
        added(3, "    cache.set(key, value)"),
        { kind: "context", line: 4, text: '"""' },
      ),
    ],
  });
  assert.deepEqual(
    betweenTwoDocstrings.warnings.map(({ rule }) => rule),
    ["multi-layer-concurrency-smell"],
  );
});

void test("debugFindings skips generated files and uses multi-language comments (P2-2)", () => {
  const result = runReviewSieve({
    ...scope,
    generatedGlobs: ["dist/**"],
    files: [
      changed("dist/bundle.js", added(1, "debugger; console.log(1);")),
      changed("src/app.min.js", added(1, "debugger;")),
      changed("scripts/deploy.sh", added(1, "# console.log(x); debugger;")),
      changed("db/query.sql", added(1, "-- console.log(x); debugger;")),
      changed("src/lib.rs", added(1, "fn f<'a>(x: &'a str) { /* debugger; */ }")),
      changed("scripts/keep.sh", added(1, "console.log(1); # review-sieve: allow-debug")),
    ],
  });
  assert.deepEqual(result.blockers, []);

  const boundaryPreserved = runReviewSieve({
    ...scope,
    files: [
      changed("db/query.sql", added(1, "select/* explanation */breakpoint();")),
      changed("src/lib.rs", added(1, "return/* explanation */breakpoint();")),
    ],
  });
  assert.deepEqual(
    boundaryPreserved.blockers.map(({ file, rule }) => ({ file, rule })),
    [
      { file: "db/query.sql", rule: "debug-leftover" },
      { file: "src/lib.rs", rule: "debug-leftover" },
    ],
  );
});

void test("sizeBudgetLoc: 0 disables size-budget and rejects invalid values (P3-1)", () => {
  const disabled = runReviewSieve({
    ...scope,
    sizeBudgetLoc: 0,
    files: [changed("src/big.ts", added(1, "const a = 1;"), added(2, "const b = 2;"))],
  });
  assert.deepEqual(disabled.warnings, []);
  assert.throws(
    () =>
      runReviewSieve({ ...scope, sizeBudgetLoc: -1, files: [changed("src/a.ts", added(1, "x"))] }),
    RangeError,
  );
  assert.throws(
    () =>
      runReviewSieve({ ...scope, sizeBudgetLoc: 1.5, files: [changed("src/a.ts", added(1, "x"))] }),
    RangeError,
  );
});
