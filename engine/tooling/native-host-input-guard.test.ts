import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { posix, resolve } from "node:path";
import test from "node:test";

import {
  SOURCE_HASH_INPUTS,
  computeSourceHash,
  parseAst,
  walkClosure,
  type RepoSnapshot,
} from "./engine-source-hash.ts";
import {
  CROSS_WORKFLOW_PATHS,
  HOST_CLOSURE_ENTRIES,
  extractNativeTests,
  isHostTestPath,
} from "./native-source-selection.ts";

type AstNode = { type: string; [key: string]: unknown };
const isNode = (v: unknown): v is AstNode =>
  typeof v === "object" && v !== null && typeof (v as AstNode).type === "string";

function readStringLiteral(node: unknown): string | undefined {
  return isNode(node) && node.type === "Literal" && typeof node.value === "string"
    ? node.value
    : undefined;
}

function resolveImportMetaUrl(node: unknown, fileDir: string): string | undefined {
  if (!isNode(node) || node.type !== "NewExpression") return undefined;
  if (!isNode(node.callee) || node.callee.name !== "URL") return undefined;
  const args: readonly unknown[] = Array.isArray(node.arguments) ? node.arguments : [];
  const spec = readStringLiteral(args[0]);
  const base = args[1];
  if (spec === undefined || !isNode(base) || base.type !== "MemberExpression") return undefined;
  if (!isNode(base.property) || base.property.name !== "url") return undefined;
  if (!isNode(base.object) || base.object.type !== "MetaProperty") return undefined;
  return posix.normalize(posix.join(fileDir, spec));
}

function isImportMetaDirname(node: unknown): boolean {
  if (!isNode(node) || node.type !== "MemberExpression") return false;
  return (
    isNode(node.property) &&
    node.property.name === "dirname" &&
    isNode(node.object) &&
    node.object.type === "MetaProperty"
  );
}

function collectBaseBindings(node: unknown, fileDir: string, bindings: Map<string, string>): void {
  if (Array.isArray(node)) {
    for (const item of node) collectBaseBindings(item, fileDir, bindings);
    return;
  }
  if (!isNode(node)) return;
  if (node.type === "VariableDeclarator" && isNode(node.id) && typeof node.id.name === "string") {
    const resolved = resolveBaseExpr(node.init, fileDir, bindings);
    if (resolved !== undefined) bindings.set(node.id.name, resolved);
  }
  for (const child of Object.values(node)) collectBaseBindings(child, fileDir, bindings);
}

function resolveBaseExpr(
  node: unknown,
  fileDir: string,
  bindings: ReadonlyMap<string, string>,
): string | undefined {
  if (isImportMetaDirname(node)) return fileDir;
  const fromUrl = resolveImportMetaUrl(node, fileDir);
  if (fromUrl !== undefined) return fromUrl;
  if (!isNode(node)) return undefined;
  if (node.type === "Identifier" && typeof node.name === "string") return bindings.get(node.name);
  if (node.type === "CallExpression") {
    const calleeName = isNode(node.callee) ? node.callee.name : undefined;
    const args: readonly unknown[] = Array.isArray(node.arguments) ? node.arguments : [];
    if (calleeName === "fileURLToPath") return resolveImportMetaUrl(args[0], fileDir);
    if (
      isNode(node.callee) &&
      node.callee.type === "MemberExpression" &&
      isNode(node.callee.object) &&
      node.callee.object.name === "process" &&
      isNode(node.callee.property) &&
      node.callee.property.name === "cwd"
    )
      return "engine";
  }
  return undefined;
}

function resolveJoinCall(
  node: AstNode,
  fileDir: string,
  bindings: ReadonlyMap<string, string>,
): string | undefined {
  const calleeName = isNode(node.callee) ? node.callee.name : undefined;
  if (calleeName !== "join" && calleeName !== "resolve") return undefined;
  const args: readonly unknown[] = Array.isArray(node.arguments) ? node.arguments : [];
  if (args.length < 2) return undefined;
  const base = resolveBaseExpr(args[0], fileDir, bindings);
  if (base === undefined) return undefined;
  const parts: string[] = [base];
  for (const arg of args.slice(1)) {
    const lit = readStringLiteral(arg);
    if (lit === undefined) return undefined;
    parts.push(lit);
  }
  return posix.normalize(posix.join(...parts));
}

function normalizeCandidate(raw: string, tracked: ReadonlySet<string>): string | undefined {
  const cleaned = raw.replace(/^\.\//u, "").replace(/\/$/u, "");
  for (const candidate of [cleaned, posix.normalize(posix.join("engine", cleaned))]) {
    if (tracked.has(candidate)) return candidate;
  }
  return undefined;
}

function walkPathRefs(
  node: unknown,
  fileDir: string,
  bindings: ReadonlyMap<string, string>,
  tracked: ReadonlySet<string>,
  found: Set<string>,
): void {
  if (Array.isArray(node)) {
    for (const item of node) walkPathRefs(item, fileDir, bindings, tracked, found);
    return;
  }
  if (!isNode(node)) return;
  if (node.type === "ImportDeclaration" || node.type === "ExportNamedDeclaration") return;
  const urlPath = resolveImportMetaUrl(node, fileDir);
  if (urlPath !== undefined) {
    const matched = normalizeCandidate(urlPath, tracked);
    if (matched !== undefined) found.add(matched);
  }
  if (node.type === "CallExpression") {
    const joined = resolveJoinCall(node, fileDir, bindings);
    if (joined !== undefined) {
      const matched = normalizeCandidate(joined, tracked);
      if (matched !== undefined) found.add(matched);
    }
  }
  const lit = readStringLiteral(node);
  if (lit !== undefined && (lit.includes("/") || lit.endsWith(".py") || lit.endsWith(".ts"))) {
    const matched = normalizeCandidate(lit, tracked);
    if (matched !== undefined) found.add(matched);
  }
  for (const child of Object.values(node)) walkPathRefs(child, fileDir, bindings, tracked, found);
}

function extractReferencedRepoFiles(
  source: string,
  filePath: string,
  tracked: ReadonlySet<string>,
): string[] {
  const { program } = parseAst(source, filePath);
  const fileDir = posix.dirname(filePath);
  const bindings = new Map<string, string>();
  collectBaseBindings(program, fileDir, bindings);
  const found = new Set<string>();
  walkPathRefs(program, fileDir, bindings, tracked, found);
  return [...found].sort();
}

const VIRTUAL_FIXTURE_REFS = new Set([
  "engine/tooling/policy-native-probe.ts -> .agents/orchestration.md",
]);

function findUnclassifiedHostRefs(
  filesToScan: readonly string[],
  readSource: (path: string) => string,
  tracked: ReadonlySet<string>,
  sFiles: ReadonlySet<string>,
  nativeTests: ReadonlySet<string>,
  hostClosure: ReadonlySet<string>,
): string[] {
  const missing: string[] = [];
  for (const file of filesToScan) {
    for (const ref of extractReferencedRepoFiles(readSource(file), file, tracked)) {
      if (sFiles.has(ref) || CROSS_WORKFLOW_PATHS.has(ref)) continue;
      const edge = `${file} -> ${ref}`;
      if (VIRTUAL_FIXTURE_REFS.has(edge)) continue;
      if (!isHostTestPath(ref, nativeTests, hostClosure)) missing.push(edge);
    }
  }
  return missing;
}

void test("all path-string references in host entries and NATIVE_TESTS are classified as host or S inputs", () => {
  const repoRoot = resolve(import.meta.dirname, "../..");
  const trackedList = execFileSync("git", ["ls-files", "-z"], { cwd: repoRoot, encoding: "utf8" })
    .split("\0")
    .filter((p) => p !== "");
  const tracked = new Set(trackedList);
  const fileReaders = new Map(
    trackedList.map((p) => [p, () => readFileSync(resolve(repoRoot, p), "utf8")]),
  );
  const snapshot: RepoSnapshot = { files: fileReaders };
  const sFiles = new Set(computeSourceHash(snapshot, SOURCE_HASH_INPUTS).files);
  const runTestsSrc = readFileSync(resolve(repoRoot, "engine/tooling/run-tests.ts"), "utf8");
  const nativeTests = new Set(extractNativeTests(runTestsSrc));
  const hostClosure = new Set<string>();
  for (const entry of [...HOST_CLOSURE_ENTRIES, ...nativeTests])
    walkClosure(entry, snapshot, hostClosure);

  const scanTargets = [...new Set([...HOST_CLOSURE_ENTRIES, ...nativeTests, ...hostClosure])]
    .filter((p) => p.endsWith(".ts") && !sFiles.has(p))
    .sort();
  const unclassified = findUnclassifiedHostRefs(
    scanTargets,
    (p) => fileReaders.get(p)?.() ?? "",
    tracked,
    sFiles,
    nativeTests,
    hostClosure,
  );
  assert.deepEqual(unclassified, [], `unclassified host path refs:\n${unclassified.join("\n")}`);

  for (const counterexample of [
    "engine/tooling/native-rpc.process.test.ts",
    "engine/tooling/daemon-client-native.process.test.ts",
    "engine/tooling/daemon-client-probe.ts",
    "engine/tooling/policy-native-probe.ts",
    "engine/contracts/events-v1.json",
    "engine/contracts/wire-v1.json",
  ]) {
    assert.ok(
      isHostTestPath(counterexample, nativeTests, hostClosure),
      `expected ${counterexample} to be classified as a host input`,
    );
  }
});

void test("host path-reference guard flags unclassified probes across literal, join, URL, and dirname styles", () => {
  const probe = "engine/tooling/unclassified-probe.ts";
  const tracked = new Set([probe, "engine/src/core/sample.process.test.ts"]);
  const samples: readonly [string, string][] = [
    ["tooling literal", 'const p = "tooling/unclassified-probe.ts"; void p;'],
    [
      "join(engine, tooling, ...)",
      'const engine = fileURLToPath(new URL("../..", import.meta.url));\nconst p = join(engine, "tooling", "unclassified-probe.ts"); void p;',
    ],
    [
      "new URL import.meta.url",
      'const p = fileURLToPath(new URL("../../tooling/unclassified-probe.ts", import.meta.url)); void p;',
    ],
    [
      "join(import.meta.dirname, ...)",
      'const p = join(import.meta.dirname, "../../tooling/unclassified-probe.ts"); void p;',
    ],
  ];
  for (const [label, src] of samples) {
    const missing = findUnclassifiedHostRefs(
      ["engine/src/core/sample.process.test.ts"],
      () => src,
      tracked,
      new Set(),
      new Set(),
      new Set(),
    );
    assert.deepEqual(
      missing,
      [`engine/src/core/sample.process.test.ts -> ${probe}`],
      `${label} must flag ${probe}`,
    );
  }
});
