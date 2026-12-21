import assert from "node:assert/strict";
import { Buffer } from "node:buffer";
import { test } from "node:test";

import { buildReviewPack, runReviewSieve, type ReviewFile, type ReviewLine } from "./entry.ts";

const scope = { base: "dfb8e275", head: "b51d27c" };

function added(line: number, text: string): ReviewLine {
  return { kind: "add", line, text };
}

function changed(path: string, ...lines: ReviewLine[]): ReviewFile {
  return { path, hunks: [{ header: "@@ -1 +1 @@", lines }] };
}

void test("sieve passes clean and metadata-only changes and reports missing scope and diff", () => {
  assert.deepEqual(
    runReviewSieve({
      ...scope,
      files: [changed("src/worker.ts", added(1, "export const ready = true;"))],
    }),
    { pass: true, blockers: [], warnings: [] },
  );
  assert.equal(runReviewSieve({ ...scope, files: [{ path: "image.png" }] }).pass, true);
  const result = runReviewSieve({ ...scope, base: " ", files: [] });
  assert.equal(result.pass, false);
  assert.deepEqual(
    result.blockers.map(({ rule }) => rule),
    ["missing-scope", "empty-diff"],
  );
});

void test("sieve reports added conflict syntax and accepts Markdown setext underlines", () => {
  const result = runReviewSieve({
    ...scope,
    files: [
      changed(
        "docs/example.md",
        added(4, "Heading"),
        added(5, "======="),
        { kind: "context", line: 10, text: "<<<<<<< HEAD" },
        added(11, "======="),
        added(13, ">>>>>>> feature"),
        { kind: "delete", line: 20, text: "<<<<<<< HEAD" },
      ),
      changed("src/worker.ts", added(2, "<<<<<<< HEAD")),
    ],
  });
  assert.equal(result.pass, false);
  assert.deepEqual(
    result.blockers.map(({ file, line, rule, severity }) => [file, line, rule, severity]),
    [
      ["docs/example.md", 11, "conflict-marker", "blocker"],
      ["docs/example.md", 13, "conflict-marker", "blocker"],
      ["src/worker.ts", 2, "conflict-marker", "blocker"],
    ],
  );
});

void test("sieve checks debug code in added production lines with exact locations", () => {
  const result = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/worker.ts",
        { kind: "delete", line: 1, text: "debugger;" },
        { kind: "context", line: 1, text: "debugger;" },
        added(2, "if (waiting) debugger;"),
        added(3, 'console.log("debug");'),
        added(4, 'const help = "debugger;";'),
        added(5, "// debugger;"),
        added(6, "/*"),
        added(7, "debugger;"),
        added(8, "*/"),
        added(9, 'console.log("report"); // review-sieve: allow-debug'),
      ),
      changed("service.py", added(7, "    breakpoint()"), added(8, "    pdb.set_trace()")),
      changed("engine/src/cli.ts", added(4, 'console.log("Usage");')),
      changed("engine/src/worker.test.ts", added(1, "debugger;")),
      changed("src/__fixtures__/worker.ts", added(1, "debugger;")),
      changed("docs/setup.md", added(4, "console.log('example');")),
    ],
  });
  assert.equal(result.pass, false);
  assert.deepEqual(
    result.blockers.map(({ file, line, rule }) => [file, line, rule]),
    [
      ["src/worker.ts", 2, "debug-leftover"],
      ["src/worker.ts", 3, "debug-leftover"],
      ["service.py", 7, "debug-leftover"],
      ["service.py", 8, "debug-leftover"],
    ],
  );
});

void test("sieve reports caller checks and runs extensions in order", () => {
  const called: string[] = [];
  const input = { ...scope, files: [{ path: "worker.ts" }] };
  const result = runReviewSieve({
    ...input,
    mergeTreeConflicts: ["src/worker.ts"],
    receiptPresent: false,
    extraChecks: [
      ({ head }) => {
        called.push(head);
        return [{ rule: "first", message: "First extension.", severity: "warning" }];
      },
      () => {
        called.push("second");
        return [{ rule: "second", message: "Second extension.", severity: "blocker" }];
      },
    ],
  });
  assert.deepEqual(called, [scope.head, "second"]);
  assert.equal(result.pass, false);
  assert.deepEqual(
    result.blockers.map(({ rule }) => rule),
    ["merge-tree-conflict", "receipt", "second"],
  );
  assert.deepEqual(
    result.warnings.map(({ rule }) => rule),
    ["first"],
  );
  assert.equal(
    runReviewSieve({ ...input, receiptPresent: true, receiptError: "Invalid receipt." }).blockers[0]
      ?.message,
    "Invalid receipt.",
  );
});

void test("pack partitions review files and preserves source and destination high-risk paths", () => {
  const result = buildReviewPack({
    ...scope,
    highRiskGlobs: ["sensitive/**"],
    files: [
      { path: "src/worker.ts" },
      { path: "src/worker.test.ts" },
      { path: "docs/design.md" },
      ...["package-lock.json", "Cargo.lock", "uv.lock", "yarn.lock"].map((path) => ({ path })),
      changed("pnpm-lock.yaml", added(1, "lockfile contents")),
      { path: "new.ts", previousPath: "old.ts", similarity: 100 },
      { path: "edited.ts", previousPath: "old-edited.ts", similarity: 99 },
      { path: "moved.yml", previousPath: ".github/workflows/check.yml", similarity: 100 },
      { path: "tools/pinned-rules.json", previousPath: "rules.json", similarity: 100 },
      { path: "packages/auth/uv.lock" },
      { path: ".hidden/security/Cargo.lock" },
      { path: "sensitive/pnpm-lock.yaml" },
    ],
  });
  assert.deepEqual(
    result.sections.tests.map(({ path }) => path),
    ["src/worker.test.ts"],
  );
  assert.deepEqual(
    result.sections.docs.map(({ path }) => path),
    ["docs/design.md"],
  );
  assert.deepEqual(
    result.sections.collapsed.map(({ reason }) => reason),
    ["lockfile", "lockfile", "lockfile", "lockfile", "lockfile", "unchanged-rename"],
  );
  assert.deepEqual(
    result.sections.production.filter(({ highRisk }) => highRisk).map(({ path }) => path),
    [
      "moved.yml",
      "tools/pinned-rules.json",
      "packages/auth/uv.lock",
      ".hidden/security/Cargo.lock",
      "sensitive/pnpm-lock.yaml",
    ],
  );
  assert.ok(result.sections.collapsed.every((file) => !("hunks" in file)));
  assert.equal(result.summary.production, 7);
  assert.equal(result.summary.highRisk, 5);
  assert.ok(result.markdown.includes('".github/workflows/check.yml" → "moved.yml"'));
});

void test("pack extracts bounded TypeScript and Python declarations from added and context lines", () => {
  const result = buildReviewPack({
    ...scope,
    files: [
      changed(
        "worker.ts",
        { kind: "context", line: 6, text: "export async function run() {" },
        added(7, "type Work = string;"),
        added(8, "interface Task {"),
        { kind: "delete", line: 9, text: "class Retired {" },
      ),
      changed("worker.py", added(2, "async def run():"), added(5, "class Job:")),
      changed(
        "large.js",
        ...Array.from({ length: 100 }, (_, index) =>
          added(index + 1, "export const " + "x".repeat(300)),
        ),
      ),
    ],
  });
  assert.deepEqual(result.skeleton.slice(0, 5), [
    { file: "worker.ts", line: 6, declaration: "export async function run() {" },
    { file: "worker.ts", line: 7, declaration: "type Work = string;" },
    { file: "worker.ts", line: 8, declaration: "interface Task {" },
    { file: "worker.py", line: 2, declaration: "async def run():" },
    { file: "worker.py", line: 5, declaration: "class Job:" },
  ]);
  assert.equal(result.skeleton.length, 80);
  assert.equal(result.skeleton[5]?.declaration.length, 180);
});

void test("pack tags Git range-diff entries and delta hunks and supplies review report headers", () => {
  const result = buildReviewPack({
    ...scope,
    files: [],
    rangeDiffLabels: { "15c2297": "F1" },
    rangeDiffLines: [
      "1:  15c2297 ! 1:  b51d27c Work",
      "    @@ sample (new)",
      "    -+old",
      "    ++new",
      "2:  1234567 = 2:  9876543 Unchanged",
      "3:  ccccccc < -:  ------- Removed",
      "    @@ removed",
      "-:  ------- > 3:  aaaaaaa New",
    ],
  });
  assert.deepEqual(result.coverage, [
    { marker: "[FIX FOR F1]", revision: "b51d27c", hunks: ["@@ sample (new)"] },
    { marker: "[UNCHANGED]", revision: "9876543", hunks: [] },
    { marker: "[NEW]", revision: "aaaaaaa", hunks: [] },
  ]);
  assert.ok(result.markdown.includes("[FIX FOR F1] @@ sample (new)"));
  assert.deepEqual(result.verdictTemplate.split("\n"), [
    "VERDICT: clean|findings",
    "FINDINGS: CLASS=COUNT ...",
    "ITEMS: F1:<class>:<real|ci|contrived> ...",
  ]);
});

void test("pack truncates complete UTF-8 rows without dropping high-risk names", () => {
  const files = [
    changed("普通.ts", added(1, "😀".repeat(300))),
    { path: "security/秘密.ts", previousPath: "security/以前.ts", similarity: 100 },
    { path: ".github/workflows/build.yml" },
  ];
  const input = { ...scope, files, maxBytes: 450 };
  const pack = buildReviewPack(input);
  assert.deepEqual(pack, buildReviewPack(input));
  assert.ok(Buffer.byteLength(pack.markdown) <= input.maxBytes);
  assert.ok(pack.markdown.includes("security/秘密.ts"));
  assert.ok(pack.markdown.includes("security/以前.ts"));
  assert.ok(pack.markdown.includes(".github/workflows/build.yml"));
  assert.ok(!pack.markdown.includes("😀"));
  assert.ok(pack.markdown.includes("Omitted "));
  assert.ok(pack.markdown.endsWith("review pack rows.\n"));
  const floor = buildReviewPack({ ...input, maxBytes: 0 });
  assert.ok(floor.markdown.includes("security/秘密.ts"));
  assert.ok(floor.markdown.includes("security/以前.ts"));
  assert.ok(floor.markdown.includes(".github/workflows/build.yml"));
  assert.ok(floor.markdown.includes("Omitted "));
});

void test("sieve scans added code after closing delimiters whose starts are outside the hunk", () => {
  const result = runReviewSieve({
    ...scope,
    files: [
      changed(
        "worker.ts",
        { kind: "context", line: 10, text: "  trailing template text" },
        { kind: "context", line: 11, text: "`;" },
        added(12, "debugger;"),
        added(13, 'console.log("debug");'),
      ),
      changed(
        "worker.py",
        { kind: "context", line: 20, text: '    """' },
        added(21, "    breakpoint()"),
      ),
      changed(
        "other.py",
        { kind: "context", line: 30, text: "    '''" },
        added(31, "    pdb.set_trace()"),
      ),
    ],
  });
  assert.deepEqual(
    result.blockers.map(({ line }) => line),
    [12, 13, 21, 31],
  );
});

void test("sieve respects escaped delimiters and detects debug code inside template expressions", () => {
  const result = runReviewSieve({
    ...scope,
    files: [
      changed(
        "worker.ts",
        added(1, "const a = `hi \\`debugger;`;"),
        added(2, "debugger;"),
        added(3, 'const b = `literal \\${console.log("ignored")}`;'),
        added(4, 'const c = `${{ nested: `${console.log("debug")}` }.nested}`;'),
        added(5, "const d = `ends with an escaped backslash \\\\`; debugger;"),
        added(6, "const e = `${"),
        added(7, '  console.log("multiline")'),
        added(8, "}`;"),
      ),
      changed(
        "worker.py",
        added(11, 'text = """hello \\""" breakpoint() world"""'),
        added(12, "breakpoint()"),
        added(13, "text = '''hello \\''' pdb.set_trace() world'''"),
        added(14, "pdb.set_trace()"),
      ),
    ],
  });
  assert.deepEqual(
    result.blockers.map(({ line }) => line),
    [2, 4, 5, 7, 12, 14],
  );
});

void test("sieve scans after regex character classes containing comment-like text", () => {
  const result = runReviewSieve({
    ...scope,
    files: [
      changed(
        "worker.ts",
        added(1, "const left = /[/*]/; debugger;"),
        added(2, 'const right = /[//]/; console.log("debug");'),
        added(3, "const pattern = /debugger;/;"),
        added(4, "const amount = a / b; debugger;"),
      ),
    ],
  });
  assert.deepEqual(
    result.blockers.map(({ line }) => line),
    [1, 2, 4],
  );
});

void test("custom glob wildcards include dotfiles and dot directories and preserve rename sources", () => {
  const paths = [
    ".env",
    ".config/auth.env",
    ".github/actions/deploy/action.yml",
    ".hidden/billing/pnpm-lock.yaml",
    ".agents/orchestration.md",
  ];
  const result = buildReviewPack({
    ...scope,
    highRiskGlobs: ["**/*.env", "**/action.y?l", "**/billing/pnpm-lock.yaml", "*/orchestration.md"],
    files: [
      ...paths.map((path) => ({ path })),
      { path: "moved.yml", previousPath: ".github/actions/setup/action.yml", similarity: 100 },
      { path: ".hidden/pnpm-lock.yaml" },
      { path: ".nested/deep/orchestration.md" },
    ],
  });
  assert.deepEqual(
    [...result.sections.production, ...result.sections.docs]
      .filter(({ highRisk }) => highRisk)
      .map(({ path }) => path),
    [...paths.slice(0, 4), "moved.yml", paths[4]],
  );
  assert.deepEqual(
    result.sections.collapsed.map(({ path }) => path),
    [".hidden/pnpm-lock.yaml"],
  );
  assert.ok(result.markdown.includes('".github/actions/setup/action.yml" → "moved.yml"'));
});

void test("high-risk hunks precede coverage and skeleton when optional rows exceed budget", () => {
  const result = buildReviewPack({
    ...scope,
    maxBytes: 600,
    files: [
      changed("security/access.ts", added(1, "checkAccess();")),
      changed("worker.ts", added(1, "export const ready = true;")),
    ],
    rangeDiffLines: ["1:  15c2297 ! 1:  b51d27c Work", "    @@ " + "x".repeat(800)],
  });
  assert.ok(result.markdown.includes("+checkAccess();"));
  assert.ok(!result.markdown.includes("export const ready"));
  assert.ok(result.markdown.includes("Omitted "));
});

void test("sieve emits blockers for mechanical CI, lint, and workflow failures", () => {
  const result = runReviewSieve({
    ...scope,
    files: [changed("src/worker.ts", added(1, "export const ok = true;"))],
    ciFailures: ["unit tests failed", "  "],
    lintFailures: ["oxlint error in worker.ts"],
    workflowFailures: ["check workflow timed out"],
  });
  assert.equal(result.pass, false);
  assert.deepEqual(
    result.blockers.map(({ rule, severity }) => [rule, severity]),
    [
      ["ci-failure", "blocker"],
      ["lint-failure", "blocker"],
      ["workflow-failure", "blocker"],
    ],
  );
  assert.equal(result.warnings.length, 0);
});

void test("sieve warns when production added+deleted lines exceed sizeBudgetLoc", () => {
  const prodLines = Array.from({ length: 4 }, (_, index) =>
    added(index + 1, `const x${index} = ${index};`),
  );
  const deletedLine: ReviewLine = { kind: "delete", line: 10, text: "const old = 1;" };
  const testLines = Array.from({ length: 10 }, (_, index) =>
    added(index + 1, `const t${index} = ${index};`),
  );

  const over = runReviewSieve({
    ...scope,
    sizeBudgetLoc: 4,
    files: [
      changed("src/worker.ts", ...prodLines, deletedLine, {
        kind: "context",
        line: 11,
        text: "// ctx",
      }),
      changed("src/worker.test.ts", ...testLines),
    ],
  });
  assert.equal(over.pass, true);
  assert.deepEqual(
    over.warnings.map(({ rule }) => rule),
    ["size-budget"],
  );

  const within = runReviewSieve({
    ...scope,
    sizeBudgetLoc: 5,
    files: [
      changed("src/worker.ts", ...prodLines, deletedLine),
      changed("src/worker.test.ts", ...testLines),
    ],
  });
  assert.deepEqual(within.warnings, []);
});

void test("sieve skips dual-engine smell by default and warns when parityPairs opt in without a shared fixture", () => {
  const defaultFullStack = runReviewSieve({
    ...scope,
    files: [
      changed("src/engine.py", added(1, "def run(): return 1")),
      changed("src/App.tsx", added(1, "export const App = () => null;")),
    ],
  });
  assert.equal(defaultFullStack.pass, true);
  assert.deepEqual(defaultFullStack.warnings, []);

  const smelled = runReviewSieve({
    ...scope,
    parityPairs: [[".rs", ".swift"]],
    files: [
      changed("src/core.rs", added(1, "pub fn run() -> i32 { 1 }")),
      changed("ios/Core.swift", added(1, "func run() -> Int { 1 }")),
    ],
  });
  assert.equal(smelled.pass, true);
  assert.deepEqual(
    smelled.warnings.map(({ rule }) => rule),
    ["dual-engine-smell"],
  );

  const withFixture = runReviewSieve({
    ...scope,
    parityPairs: [[".py", ".ts"]],
    files: [
      changed("src/engine.py", added(1, "def run(): return 1")),
      changed("src/engine.ts", added(1, "export const run = () => 1;")),
      { path: "tests/fixtures/engine-vectors.json" },
    ],
  });
  assert.deepEqual(withFixture.warnings, []);
});

void test("sieve warns on dual-engine smell for JS/TS variants and ignores doc vector JSON (F4)", () => {
  for (const ext of [".jsx", ".cjs", ".cts", ".mts"]) {
    const smelled = runReviewSieve({
      ...scope,
      parityPairs: [[".py", ".jsx,.cjs,.cts,.mts"]],
      files: [
        changed("src/engine.py", added(1, "def run(): return 1")),
        changed(`src/ui${ext}`, added(1, "export const run = () => 1;")),
        { path: "docs/vector-diagram.json" },
      ],
    });
    assert.equal(smelled.pass, true);
    assert.deepEqual(
      smelled.warnings.map(({ rule }) => rule),
      ["dual-engine-smell"],
    );
  }
});

void test("sieve warns when added production lines combine multiple concurrency layers", () => {
  const singleLayer = runReviewSieve({
    ...scope,
    files: [changed("src/cache.ts", added(1, "const entry = cache.get(key);"))],
  });
  assert.deepEqual(singleLayer.warnings, []);

  const stringsAndComments = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/labels.ts",
        added(1, 'export const labels = { left: "Cancel", right: "Clear cache" };'),
        added(2, "// singleflight cache AbortController"),
      ),
    ],
  });
  assert.deepEqual(stringsAndComments.warnings, []);

  const multiLayer = runReviewSieve({
    ...scope,
    files: [
      changed(
        "src/coordinator.ts",
        added(1, "const cached = cache.get(key);"),
        added(2, "const controller = new AbortController();"),
        { kind: "delete", line: 3, text: "const sf = singleflight(key);" },
      ),
    ],
  });
  assert.equal(multiLayer.pass, true);
  assert.deepEqual(
    multiLayer.warnings.map(({ rule }) => rule),
    ["multi-layer-concurrency-smell"],
  );
});
