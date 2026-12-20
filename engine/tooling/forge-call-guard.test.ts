import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";

import {
  APPROVED_FORGE_CALLERS,
  scanEngineForDirectForgeCalls,
  scanSourceForDirectForgeCalls,
} from "./forge-call-guard.ts";

void test("allows gateway, allowlisted callers, test files, comments, and shadowed fetch", () => {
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

  const clean = [
    '// Never call fetch("https://api.github.com/repos/a/b") directly',
    "/* Or spawn('gh', ['api', '/user']) */",
    'export const url = "https://example.com/health";',
    'export function local(fetch: (u: string) => void) { fetch("https://example.com"); }',
    "export function loop(items: string[]) { for (const fetch of items) void fetch; }",
  ].join("\n");
  assert.deepEqual(scanSourceForDirectForgeCalls("src/clean.ts", clean), []);

  const importedShadow = [
    'import { fetch } from "./fixture.ts";',
    'export async function run() { return fetch("/"); }',
  ].join("\n");
  assert.deepEqual(scanSourceForDirectForgeCalls("src/shadow-import.ts", importedShadow), []);

  const defaultShadow = [
    'import fetch from "./fixture.ts";',
    'export async function run() { return fetch("/"); }',
  ].join("\n");
  assert.deepEqual(scanSourceForDirectForgeCalls("src/shadow-default.ts", defaultShadow), []);
});

void test("rejects named, aliased, namespace, destructured, and require gh subprocess calls", () => {
  const source = [
    'import { execFile, execFile as run, execSync } from "node:child_process";',
    'import * as cp from "node:child_process";',
    'import { createRequire } from "node:module";',
    'export function named() { return execFile("gh", ["pr", "view", "1"]); }',
    'export function aliased() { return run("gh", ["pr", "list"]); }',
    'export function namespaced() { return cp.execFile("gh", ["api", "user"]); }',
    "export function destructured() {",
    "  const { execFile: localRun } = cp;",
    '  return localRun("gh", ["repo", "view"]);',
    "}",
    "export function viaCreateRequire() {",
    "  const req = createRequire(import.meta.url);",
    '  const { spawn: runSpawn } = req("node:child_process");',
    '  return runSpawn("gh", ["issue", "list"]);',
    "}",
    'export function shellLoad() { return execSync("gh pr list"); }',
  ].join("\n");
  const violations = scanSourceForDirectForgeCalls("src/unrouted-gh.ts", source);
  assert.deepEqual(
    violations.map((v) => ({ line: v.line, kind: v.kind })),
    [
      { line: 4, kind: "direct-gh-subprocess" },
      { line: 5, kind: "direct-gh-subprocess" },
      { line: 6, kind: "direct-gh-subprocess" },
      { line: 9, kind: "direct-gh-subprocess" },
      { line: 14, kind: "direct-gh-subprocess" },
      { line: 16, kind: "direct-gh-subprocess" },
    ],
  );
});

void test("rejects dynamic import and aliased createRequire gh subprocess calls", () => {
  const source = [
    'import { createRequire as makeRequire } from "node:module";',
    'import * as mod from "node:module";',
    "export async function dynamicNs() {",
    '  const cp = await import("node:child_process");',
    '  return cp.execFile("gh", ["pr", "list"]);',
    "}",
    "export async function dynamicDestructured() {",
    '  const { execFile: run } = await import("node:child_process");',
    '  return run("gh", ["pr", "view", "1"]);',
    "}",
    "export async function dynamicInline() {",
    '  return (await import("node:child_process")).execFile("gh", ["api", "user"]);',
    "}",
    "export function aliasedCreateRequire() {",
    "  const req = makeRequire(import.meta.url);",
    '  return req("node:child_process").execFile("gh", ["issue", "list"]);',
    "}",
    "export function namespaceCreateRequire() {",
    "  const req = mod.createRequire(import.meta.url);",
    '  const { spawn } = req("node:child_process");',
    '  return spawn("gh", ["repo", "view"]);',
    "}",
  ].join("\n");
  const violations = scanSourceForDirectForgeCalls("src/dynamic-gh.ts", source);
  assert.deepEqual(
    violations.map((v) => ({ line: v.line, kind: v.kind })),
    [
      { line: 5, kind: "direct-gh-subprocess" },
      { line: 9, kind: "direct-gh-subprocess" },
      { line: 12, kind: "direct-gh-subprocess" },
      { line: 16, kind: "direct-gh-subprocess" },
      { line: 21, kind: "direct-gh-subprocess" },
    ],
  );
});

void test("rejects raw fetch, aliased fetch, globalThis.fetch, and api.github.com URLs", () => {
  const source = [
    "export async function raw() {",
    '  await fetch("https://example.com/data");',
    "}",
    "export async function aliased() {",
    "  const f = fetch;",
    '  await f("https://api.github.com/repos/acme/widgets");',
    "}",
    "export async function globalAlias() {",
    "  const g = globalThis.fetch;",
    '  await g("https://example.com/other");',
    "}",
    "export async function destructuredGlobal() {",
    "  const { fetch: df } = globalThis;",
    '  await df("https://example.com/third");',
    "}",
  ].join("\n");
  const violations = scanSourceForDirectForgeCalls("src/unrouted-fetch.ts", source);
  assert.deepEqual(
    violations.map((v) => ({ line: v.line, kind: v.kind })),
    [
      { line: 2, kind: "direct-fetch-call" },
      { line: 6, kind: "direct-fetch-call" },
      { line: 6, kind: "direct-github-api-url" },
      { line: 10, kind: "direct-fetch-call" },
      { line: 14, kind: "direct-fetch-call" },
    ],
  );
});

void test("current engine/src has zero unapproved direct forge calls", () => {
  const engineRoot = join(import.meta.dirname, "..");
  assert.deepEqual(scanEngineForDirectForgeCalls(engineRoot), []);
});
