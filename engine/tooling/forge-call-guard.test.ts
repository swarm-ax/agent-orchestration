import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import {
  APPROVED_FORGE_CALLERS,
  scanEngineForDirectForgeCalls,
  scanSourceForDirectForgeCalls,
} from "./forge-call-guard.ts";

void test("allows gateway, allowlisted callers, test files, and comments", () => {
  const directCode = [
    'const res = await fetch("https://api.github.com/repos/a/b");',
    'spawn("gh", ["pr", "list"]);',
  ].join("\n");
  assert.deepEqual(
    scanSourceForDirectForgeCalls("src/singleflight/forge-client.ts", directCode),
    [],
  );
  assert.deepEqual(scanSourceForDirectForgeCalls("src/receipt-head.ts", directCode), []);
  assert.deepEqual(scanSourceForDirectForgeCalls("src/foo.test.ts", directCode), []);
  assert.deepEqual(
    scanSourceForDirectForgeCalls("src/custom.ts", directCode, {
      ...APPROVED_FORGE_CALLERS,
      "src/custom.ts": "Test allowlist entry.",
    }),
    [],
  );

  const commented = [
    '// Never call fetch("https://api.github.com/repos/a/b") directly',
    "/* Or spawn('gh', ['api', '/user']) */",
    'export const url = "https://example.com/health";',
  ].join("\n");
  assert.deepEqual(scanSourceForDirectForgeCalls("src/clean.ts", commented), []);
});

void test("rejects unrouted api.github.com and direct gh subprocess calls", () => {
  const source = [
    "export async function load() {",
    '  await fetch("https://api.github.com/repos/acme/widgets");',
    '  return spawn("gh", ["pr", "view", "1"]);',
    "}",
    "export function syncLoad() {",
    '  return execFileSync(\n    "gh",\n    ["api", "repos/acme/widgets"],\n  );',
    "}",
    'export function shellLoad() { return exec("gh pr list"); }',
  ].join("\n");
  const violations = scanSourceForDirectForgeCalls("src/unrouted.ts", source);
  assert.deepEqual(
    violations.map((v) => ({ line: v.line, kind: v.kind })),
    [
      { line: 2, kind: "direct-github-api-url" },
      { line: 3, kind: "direct-gh-subprocess" },
      { line: 6, kind: "direct-gh-subprocess" },
      { line: 11, kind: "direct-gh-subprocess" },
    ],
  );
});

void test("current engine/src has zero unapproved direct forge calls", () => {
  const engineRoot = join(import.meta.dirname, "..");
  assert.deepEqual(scanEngineForDirectForgeCalls(engineRoot), []);
});
