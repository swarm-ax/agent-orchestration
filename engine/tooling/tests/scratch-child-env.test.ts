import assert from "node:assert/strict";
import { globSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createRequire } from "node:module";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { runGates } from "../fast-gates.ts";
import { scratchChildEnv, scratchRoot } from "../scratch-root.ts";

type AstNode = { type: string; start?: number; end?: number; [key: string]: unknown };
type ParseSyncFn = (filename: string, sourceText: string) => { program: AstNode };

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const TOOLING_ROOT = join(ENGINE_ROOT, "tooling");

const CHILD_PROCESS_MODULES = new Set(["node:child_process", "child_process"]);
const CHILD_PROCESS_FNS = new Set([
  "spawn",
  "spawnSync",
  "exec",
  "execSync",
  "execFile",
  "execFileSync",
  "fork",
]);
const SKIP_KEYS = new Set(["type", "start", "end", "loc", "span"]);
const WRAPPERS = new Set([
  "ChainExpression",
  "ParenthesizedExpression",
  "TSAsExpression",
  "TSSatisfiesExpression",
  "TSNonNullExpression",
  "TSTypeAssertion",
]);

const ALLOWLIST: Readonly<Record<string, string>> = {
  "tooling/added-comments.ts": "Read-only git diff guard; inherits caller scratch environment.",
  "tooling/cancel-obsolete-merge-groups.ts":
    "CI merge-group gh CLI helper; does not write scratch fixtures.",
  "tooling/ci-edit-reuse.ts": "CI read-only git/gh probe; does not create scratch files.",
  "tooling/compiler-compare-run.ts":
    "Ad-hoc compiler comparison benchmark outside P6a verification runners.",
  "tooling/daemon-client-benchmark.ts": "Ad-hoc daemon benchmark harness outside P6a scope.",
  "tooling/daemon-fixture.ts": "Benchmark fixture helper outside P6a verification runners.",
  "tooling/daemon-perf-bench.ts": "Ad-hoc daemon benchmark harness outside P6a scope.",
  "tooling/engine-source-hash.ts":
    "Read-only git cat-file/diff hash helper; does not create temp files.",
  "tooling/evals/adapter.ts": "Eval runner harness outside P6a verification scope.",
  "tooling/evals/mcp-record.ts": "Eval MCP recorder outside P6a verification scope.",
  "tooling/evals/run.ts": "Eval runner harness outside P6a verification scope.",
  "tooling/evals/shim.ts": "Eval shim wrapper outside P6a verification scope.",
  "tooling/expect-rule-cases.ts": "Rule-case helper invoking oxlint; read-only lint check.",
  "tooling/function-limits.ts": "Read-only oxlint guard; does not allocate scratch.",
  "tooling/ledger-bench.ts": "Ad-hoc ledger benchmark outside P6a verification scope.",
  "tooling/line-headroom.ts": "Read-only git diff guard; does not allocate scratch.",
  "tooling/local-priority.ts":
    "Generic CLI slot wrapper; inherits caller environment without allocating scratch.",
  "tooling/merge-group-unit-replay.ts": "CI replay utility outside P6a local wiring scope.",
  "tooling/no-python-bundle-smoke-cases.ts": "CI bundle smoke test harness outside P6a scope.",
  "tooling/no-python-bundle-smoke.ts": "CI bundle smoke test harness outside P6a scope.",
  "tooling/oxlint-config-guard.ts": "Read-only git ls-files guard; does not allocate scratch.",
  "tooling/parity/installed-dispatch.ts":
    "Bubblewrap sandbox explicitly isolates /tmp inside container.",
  "tooling/parity/ledger-scan-native-probe.ts": "Ad-hoc native probe outside P6a scope.",
  "tooling/parity/must-native.ts":
    "Parity runner builds isolated sandbox env per case (migrated in P6b/P6c).",
  "tooling/parity/node-pin-check.ts": "Read-only git tag check; does not allocate scratch.",
  "tooling/parity/node-pin-release.ts": "Release helper outside P6a verification scope.",
  "tooling/parity/select-journal-fixture.ts": "Ad-hoc parity fixture helper outside P6a scope.",
  "tooling/parity/twin/box.ts": "Twin bwrap runner isolates its own tmpfs (P6b scope).",
  "tooling/parity/twin/copies.ts": "Twin detached cleanup watcher and cp helper (P6b scope).",
  "tooling/parity/twin/twin.ts": "Twin probe command (P6b scope).",
  "tooling/projection-benchmark.ts": "Ad-hoc projection benchmark outside P6a scope.",
  "tooling/release/check.ts": "Release verification script outside P6a scope.",
  "tooling/release/forge.ts": "Release gh CLI wrapper outside P6a scope.",
  "tooling/release/git.ts": "Release git CLI wrapper outside P6a scope.",
  "tooling/scratch-dir.ts":
    "Scratch lifecycle manager itself; spawns detached /bin/sh rm -rf watcher on cwd=/.",
  "tooling/select-process-tests.ts":
    "Read-only git diff --name-only selector; does not allocate scratch.",
  "tooling/shadow-counts.ts": "Ad-hoc shadow-count comparison script outside P6a scope.",
  "tooling/test-timing/lint.ts": "Read-only oxlint plugin runner; does not allocate scratch.",
};

const REQUIRED_P6A_FILES = [
  "tooling/build-identity.ts",
  "tooling/fast-gates.ts",
  "tooling/native-build.ts",
  "tooling/run-tests.ts",
  "tooling/run-tool.ts",
] as const;

function loadParseSync(): ParseSyncFn {
  const knipPkg = realpathSync(join(ENGINE_ROOT, "node_modules", "knip", "package.json"));
  const req = createRequire(knipPkg);
  return (req("oxc-parser") as { parseSync: ParseSyncFn }).parseSync;
}

const parseSync = loadParseSync();

function isNode(value: unknown): value is AstNode {
  return (
    typeof value === "object" && value !== null && "type" in value && typeof value.type === "string"
  );
}

function unwrap(node: AstNode | undefined): AstNode | undefined {
  let current = node;
  while (current !== undefined && WRAPPERS.has(current.type)) {
    current = isNode(current.expression) ? current.expression : undefined;
  }
  return current;
}

function walk(node: AstNode, visit: (current: AstNode) => void): void {
  visit(node);
  for (const [key, value] of Object.entries(node)) {
    if (SKIP_KEYS.has(key)) continue;
    if (isNode(value)) walk(value, visit);
    else if (Array.isArray(value)) {
      for (const item of value) {
        if (isNode(item)) walk(item, visit);
      }
    }
  }
}

function containsCall(node: AstNode | undefined, names: ReadonlySet<string>): boolean {
  if (node === undefined) return false;
  let found = false;
  walk(node, (current) => {
    if (found || current.type !== "CallExpression") return;
    const callee = unwrap(isNode(current.callee) ? current.callee : undefined);
    if (callee?.type === "Identifier" && typeof callee.name === "string" && names.has(callee.name))
      found = true;
    if (
      callee?.type === "MemberExpression" &&
      isNode(callee.property) &&
      callee.property.type === "Identifier" &&
      typeof callee.property.name === "string" &&
      names.has(callee.property.name)
    )
      found = true;
  });
  return found;
}

type ChildCall = {
  callee: string;
  usesHelper: boolean;
  line: number;
};

function lineAt(source: string, offset: number): number {
  let line = 1;
  for (let i = 0; i < offset && i < source.length; i++) {
    if (source.charCodeAt(i) === 10) line++;
  }
  return line;
}

function envPropertyOfOptions(args: AstNode[]): AstNode | undefined {
  for (const arg of args) {
    const expr = unwrap(arg);
    if (expr?.type !== "ObjectExpression" || !Array.isArray(expr.properties)) continue;
    for (const prop of expr.properties) {
      if (!isNode(prop) || prop.type !== "Property") continue;
      const key = isNode(prop.key) ? prop.key : undefined;
      const name =
        key?.type === "Identifier"
          ? key.name
          : key?.type === "Literal" && typeof key.value === "string"
            ? key.value
            : undefined;
      if (name === "env" && isNode(prop.value)) return prop.value;
    }
  }
  return undefined;
}

type ImportTables = {
  cpFns: Set<string>;
  cpNamespaces: Set<string>;
  testRunFns: Set<string>;
  supervisorFns: Set<string>;
  helperNames: Set<string>;
};

function identName(node: unknown): string {
  return isNode(node) && node.type === "Identifier" && typeof node.name === "string"
    ? node.name
    : "";
}

function recordImportSpec(mod: string, spec: AstNode, tables: ImportTables): void {
  const local = identName(spec.local);
  if (local === "") return;
  if (CHILD_PROCESS_MODULES.has(mod)) {
    if (spec.type === "ImportNamespaceSpecifier") tables.cpNamespaces.add(local);
    else if (spec.type === "ImportSpecifier" && CHILD_PROCESS_FNS.has(identName(spec.imported)))
      tables.cpFns.add(local);
    return;
  }
  if (spec.type !== "ImportSpecifier") return;
  const imported = identName(spec.imported);
  if (mod === "node:test" && imported === "run") tables.testRunFns.add(local);
  else if (mod.endsWith("/lifecycle-supervisor.ts") && imported === "superviseCommand")
    tables.supervisorFns.add(local);
  else if (
    (mod.endsWith("/scratch-root.ts") || mod.endsWith("/scratch-dir.ts")) &&
    imported === "scratchChildEnv"
  )
    tables.helperNames.add(local);
}

function collectImports(program: AstNode): ImportTables {
  const tables: ImportTables = {
    cpFns: new Set(),
    cpNamespaces: new Set(),
    testRunFns: new Set(),
    supervisorFns: new Set(),
    helperNames: new Set(),
  };
  for (const stmt of Array.isArray(program.body) ? program.body : []) {
    if (!isNode(stmt) || stmt.type !== "ImportDeclaration") continue;
    const mod =
      isNode(stmt.source) && typeof stmt.source.value === "string" ? stmt.source.value : "";
    for (const spec of Array.isArray(stmt.specifiers) ? stmt.specifiers : []) {
      if (isNode(spec)) recordImportSpec(mod, spec, tables);
    }
  }
  return tables;
}

function paramName(param: unknown): string {
  if (!isNode(param)) return "";
  if (param.type === "Identifier") return identName(param);
  return param.type === "AssignmentPattern" ? identName(param.left) : "";
}

function collectHelperBindings(
  program: AstNode,
  helperNames: ReadonlySet<string>,
): { envVars: Set<string>; boundParams: Set<string> } {
  const envVars = new Set<string>();
  const fnParams = new Map<string, string[]>();

  walk(program, (node) => {
    if (
      node.type === "VariableDeclarator" &&
      isNode(node.init) &&
      containsCall(node.init, helperNames)
    ) {
      const name = identName(node.id);
      if (name !== "") envVars.add(name);
    }
    if (node.type === "FunctionDeclaration" && Array.isArray(node.params)) {
      const name = identName(node.id);
      if (name !== "") fnParams.set(name, node.params.map(paramName));
    }
  });

  const boundParams = new Set<string>();
  walk(program, (node) => {
    if (node.type !== "CallExpression" || !Array.isArray(node.arguments)) return;
    const fnName = identName(unwrap(isNode(node.callee) ? node.callee : undefined));
    const params = fnParams.get(fnName);
    if (params === undefined) return;
    node.arguments.forEach((arg, index) => {
      if (!isNode(arg)) return;
      const argName = identName(unwrap(arg));
      if (envVars.has(argName) || containsCall(arg, helperNames)) {
        const param = params[index];
        if (param !== undefined && param !== "") boundParams.add(`${fnName}:${param}`);
      }
    });
  });

  return { envVars, boundParams };
}

function matchChildCallee(node: AstNode, tables: ImportTables): string | undefined {
  const callee = unwrap(isNode(node.callee) ? node.callee : undefined);
  const direct = identName(callee);
  if (
    direct !== "" &&
    (tables.cpFns.has(direct) || tables.testRunFns.has(direct) || tables.supervisorFns.has(direct))
  ) {
    return direct;
  }
  if (callee?.type !== "MemberExpression") return undefined;
  const obj = identName(callee.object);
  const prop = identName(callee.property);
  return tables.cpNamespaces.has(obj) && CHILD_PROCESS_FNS.has(prop) ? `${obj}.${prop}` : undefined;
}

function callUsesHelper(
  node: AstNode,
  currentFn: string,
  helperNames: ReadonlySet<string>,
  envVars: ReadonlySet<string>,
  boundParams: ReadonlySet<string>,
): boolean {
  const args = Array.isArray(node.arguments) ? node.arguments.filter(isNode) : [];
  const envExpr = envPropertyOfOptions(args);
  if (envExpr === undefined) return false;
  if (containsCall(envExpr, helperNames)) return true;
  const varName = identName(unwrap(envExpr));
  return varName !== "" && (envVars.has(varName) || boundParams.has(`${currentFn}:${varName}`));
}

function scanSource(filename: string, source: string): ChildCall[] {
  const { program } = parseSync(filename, source);
  const tables = collectImports(program);
  const { envVars, boundParams } = collectHelperBindings(program, tables.helperNames);
  const calls: ChildCall[] = [];

  const visitWithFn = (node: AstNode, currentFn: string) => {
    const fnId = node.type === "FunctionDeclaration" ? identName(node.id) : "";
    const nextFn = fnId !== "" ? fnId : currentFn;
    if (node.type === "CallExpression") {
      const matched = matchChildCallee(node, tables);
      if (matched !== undefined) {
        calls.push({
          callee: matched,
          usesHelper: callUsesHelper(node, nextFn, tables.helperNames, envVars, boundParams),
          line: lineAt(source, typeof node.start === "number" ? node.start : 0),
        });
      }
    }
    for (const [key, value] of Object.entries(node)) {
      if (SKIP_KEYS.has(key)) continue;
      if (isNode(value)) visitWithFn(value, nextFn);
      else if (Array.isArray(value))
        value.forEach((item) => {
          if (isNode(item)) visitWithFn(item, nextFn);
        });
    }
  };
  visitWithFn(program, "<module>");
  return calls;
}

void test("scratchChildEnv sets TMPDIR, TMP, TEMP, and AO_TEST_TMPDIR to the managed folder", () => {
  const env = scratchChildEnv("/managed/run", {
    PATH: "/usr/bin",
    TMPDIR: "/other/tmpdir",
    TMP: "/other/tmp",
    TEMP: "/other/temp",
    AO_TEST_TMPDIR: "/other/ao",
  });
  assert.equal(env.TMPDIR, "/managed/run");
  assert.equal(env.TMP, "/managed/run");
  assert.equal(env.TEMP, "/managed/run");
  assert.equal(env.AO_TEST_TMPDIR, "/managed/run");
  assert.equal(env.AO_SCRATCH_MANAGED_DIR, undefined);
  const withManaged = scratchChildEnv("/managed/run/sub", { PATH: "/usr/bin" }, "/managed/run");
  assert.equal(withManaged.AO_SCRATCH_MANAGED_DIR, "/managed/run");
  const inherited = scratchChildEnv(undefined, {
    TMPDIR: "/managed/inherited",
    TMP: "/stale",
    TEMP: "/stale",
    AO_TEST_TMPDIR: "/stale",
  });
  assert.deepEqual(
    [inherited.TMPDIR, inherited.TMP, inherited.TEMP, inherited.AO_TEST_TMPDIR],
    ["/managed/inherited", "/managed/inherited", "/managed/inherited", "/managed/inherited"],
  );
});

void test("AST scanner rejects fde9ab25a git spawn without scratchChildEnv and accepts helper usage", () => {
  const fdeGit = `
import { spawnSync } from "node:child_process";
function commitTree(repoRoot: string, env: NodeJS.ProcessEnv): string {
  const gitEnv = { ...env, GIT_CEILING_DIRECTORIES: repoRoot };
  return spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repoRoot, env: gitEnv }).stdout;
}`;
  const bad = scanSource("tooling/build-identity.ts", fdeGit);
  assert.equal(bad.length, 1);
  assert.equal(bad[0]?.usesHelper, false);

  const inherited = `
import { spawnSync } from "node:child_process";
spawnSync("oxlint", ["."], { stdio: "inherit" });`;
  assert.equal(scanSource("tooling/run-tests.ts", inherited)[0]?.usesHelper, false);

  const good = `
import { spawnSync } from "node:child_process";
import { scratchChildEnv } from "./scratch-root.ts";
function commitTree(repoRoot: string, env: NodeJS.ProcessEnv): string {
  const gitEnv = { ...scratchChildEnv(undefined, env), GIT_CEILING_DIRECTORIES: repoRoot };
  return spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repoRoot, env: gitEnv }).stdout;
}`;
  assert.equal(scanSource("tooling/build-identity.ts", good)[0]?.usesHelper, true);
});

void test("every engine/tooling child spawn goes through scratchChildEnv or an allowlisted reason", () => {
  for (const required of REQUIRED_P6A_FILES) {
    assert.equal(
      required in ALLOWLIST,
      false,
      `${required} must use scratchChildEnv, not allowlist`,
    );
  }
  for (const [file, reason] of Object.entries(ALLOWLIST)) {
    assert.ok(reason.trim().length > 10, `Allowlist entry ${file} must carry a non-empty reason`);
  }
  const files = globSync("**/*.ts", {
    cwd: TOOLING_ROOT,
    exclude: ["**/*.test.ts", "**/tests/**", "**/node_modules/**"],
  })
    .map((rel) => `tooling/${rel.replaceAll("\\", "/")}`)
    .sort();

  const violations: string[] = [];
  const usedAllowlist = new Set<string>();

  for (const rel of files) {
    const source = readFileSync(join(ENGINE_ROOT, rel), "utf8");
    const calls = scanSource(rel, source);
    const missing = calls.filter((call) => !call.usesHelper);
    if (missing.length === 0) continue;
    if (rel in ALLOWLIST) {
      usedAllowlist.add(rel);
      continue;
    }
    for (const call of missing) {
      violations.push(`${rel}:${call.line}: ${call.callee}() must build env via scratchChildEnv()`);
    }
  }

  const stale = Object.keys(ALLOWLIST).filter((file) => !usedAllowlist.has(file));
  assert.deepEqual(
    violations,
    [],
    `Unreviewed child spawns without scratchChildEnv:\n${violations.join("\n")}`,
  );
  assert.deepEqual(
    stale,
    [],
    `Remove stale scratchChildEnv allowlist entries: ${stale.join(", ")}`,
  );
});

void test("fast-gates runGates aligns child TMPDIR, TMP, TEMP, and AO_TEST_TMPDIR via scratchChildEnv", async (t) => {
  const dir = mkdtempSync(join(scratchRoot(), "ao-fg-env-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const out = join(dir, "vars.txt");
  const saved = {
    TMPDIR: process.env.TMPDIR,
    TMP: process.env.TMP,
    TEMP: process.env.TEMP,
    AO_TEST_TMPDIR: process.env.AO_TEST_TMPDIR,
  };
  process.env.TMPDIR = dir;
  process.env.TMP = join(dir, "stale-tmp");
  process.env.TEMP = join(dir, "stale-temp");
  process.env.AO_TEST_TMPDIR = join(dir, "stale-ao");
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) Reflect.deleteProperty(process.env, k);
      else process.env[k] = v;
    }
  });
  const quiet = { log() {}, warn() {}, error() {} };
  const cmd = `${JSON.stringify(process.execPath)} -e ${JSON.stringify(
    `require("node:fs").writeFileSync(${JSON.stringify(out)}, [process.env.TMPDIR, process.env.TMP, process.env.TEMP, process.env.AO_TEST_TMPDIR].join("\\n"))`,
  )}`;
  const code = await runGates(new Map([["env-check", cmd]]), new Set(), quiet);
  assert.equal(code, 0);
  assert.deepEqual(readFileSync(out, "utf8").split("\n"), [dir, dir, dir, dir]);
});
