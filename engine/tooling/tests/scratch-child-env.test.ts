import assert from "node:assert/strict";
import { chmodSync, globSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { runGates } from "../fast-gates.ts";
import { scratchChildEnv, scratchRoot } from "../scratch-root.ts";
import { scanSource } from "./scratch-env-scan.ts";

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const TOOLING_ROOT = join(ENGINE_ROOT, "tooling");

const ALLOWLIST: Readonly<Record<string, string>> = {
  "tooling/added-comments.ts": "Read-only git diff guard; inherits caller scratch environment.",
  "tooling/cancel-obsolete-merge-groups.ts":
    "CI merge-group gh CLI helper; does not write scratch fixtures.",
  "tooling/ci-edit-reuse.ts": "CI read-only git/gh probe; does not create scratch files.",
  "tooling/compiler-compare-run.ts":
    "Ad-hoc compiler comparison benchmark outside P6a verification runners.",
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
  "tooling/daemon-client-benchmark.ts",
  "tooling/fast-gates.ts",
  "tooling/native-build.ts",
  "tooling/run-tests.ts",
  "tooling/run-tool.ts",
] as const;

void test("scratchChildEnv prefers writable AO_TEST_TMPDIR over TMPDIR and sets all four vars", (t) => {
  const root = mkdtempSync(join(scratchRoot(), "ao-sce-"));
  const validAo = join(root, "valid-ao");
  const lockedTmp = join(root, "locked-tmp");
  const validTmp = join(root, "valid-tmp");
  for (const dir of [validAo, lockedTmp, validTmp]) mkdirSync(dir);
  chmodSync(lockedTmp, 0o500);
  t.after(() => {
    chmodSync(lockedTmp, 0o700);
    rmSync(root, { recursive: true, force: true });
  });

  const explicit = scratchChildEnv("/managed/run", {
    PATH: "/usr/bin",
    TMPDIR: lockedTmp,
    TMP: "/other/tmp",
    TEMP: "/other/temp",
    AO_TEST_TMPDIR: validAo,
  });
  assert.deepEqual(
    [explicit.TMPDIR, explicit.TMP, explicit.TEMP, explicit.AO_TEST_TMPDIR],
    ["/managed/run", "/managed/run", "/managed/run", "/managed/run"],
  );
  assert.equal(explicit.AO_SCRATCH_MANAGED_DIR, undefined);

  const withManaged = scratchChildEnv("/managed/run/sub", { PATH: "/usr/bin" }, "/managed/run");
  assert.equal(withManaged.AO_SCRATCH_MANAGED_DIR, "/managed/run");

  const aoWinsOverUnwritable = scratchChildEnv(undefined, {
    TMPDIR: lockedTmp,
    TMP: lockedTmp,
    TEMP: lockedTmp,
    AO_TEST_TMPDIR: validAo,
  });
  assert.deepEqual(
    [
      aoWinsOverUnwritable.TMPDIR,
      aoWinsOverUnwritable.TMP,
      aoWinsOverUnwritable.TEMP,
      aoWinsOverUnwritable.AO_TEST_TMPDIR,
    ],
    [validAo, validAo, validAo, validAo],
  );

  const aoWinsOverWritableTmp = scratchChildEnv(undefined, {
    TMPDIR: validTmp,
    AO_TEST_TMPDIR: validAo,
  });
  assert.deepEqual(
    [
      aoWinsOverWritableTmp.TMPDIR,
      aoWinsOverWritableTmp.TMP,
      aoWinsOverWritableTmp.TEMP,
      aoWinsOverWritableTmp.AO_TEST_TMPDIR,
    ],
    [validAo, validAo, validAo, validAo],
  );

  const fallbackTmpdir = scratchChildEnv(undefined, {
    TMPDIR: validTmp,
    TMP: "/stale",
    TEMP: "/stale",
  });
  assert.deepEqual(
    [fallbackTmpdir.TMPDIR, fallbackTmpdir.TMP, fallbackTmpdir.TEMP, fallbackTmpdir.AO_TEST_TMPDIR],
    [validTmp, validTmp, validTmp, validTmp],
  );
});

void test("AST binding scanner flags every child_process import/require/getBuiltinModule form and post-helper overwrite", () => {
  const failingFixtures: [string, string][] = [
    ["default import", `import cp from "node:child_process"; cp.spawn("echo", []);`],
    ["namespace import", `import * as cp from "node:child_process"; cp.execFileSync("echo", []);`],
    ["named import", `import { spawnSync } from "node:child_process"; spawnSync("echo", []);`],
    ["aliased named import", `import { execFile as ef } from "child_process"; ef("echo", []);`],
    ["require destructure", `const { exec } = require("node:child_process"); exec("echo");`],
    [
      "createRequire binding",
      `import { createRequire } from "node:module";
       const req = createRequire(import.meta.url);
       const cp = req("child_process");
       cp.execSync("echo");`,
    ],
    [
      "process.getBuiltinModule destructure",
      `const { fork } = process.getBuiltinModule("node:child_process"); fork("worker.js");`,
    ],
    [
      "process.getBuiltinModule direct call",
      `process.getBuiltinModule("child_process").spawn("echo", []);`,
    ],
    [
      "fde9ab25a git spawn",
      `import { spawnSync } from "node:child_process";
       function commitTree(repoRoot: string, env: NodeJS.ProcessEnv): string {
         const gitEnv = { ...env, GIT_CEILING_DIRECTORIES: repoRoot };
         return spawnSync("git", ["rev-parse", "HEAD^{tree}"], { cwd: repoRoot, env: gitEnv }).stdout;
       }`,
    ],
    [
      "overwrite after scratchChildEnv spread",
      `import { spawnSync } from "node:child_process";
       import { scratchChildEnv } from "./scratch-root.ts";
       const env = { ...scratchChildEnv("/dir"), TMPDIR: "/evil" };
       spawnSync("git", ["status"], { env });`,
    ],
  ];
  for (const [label, snippet] of failingFixtures) {
    const found = scanSource("tooling/sample.ts", snippet);
    assert.ok(found.length >= 1, `${label}: expected at least one detected child call`);
    assert.equal(found[0]?.usesHelper, false, `${label}: must fail helper verification`);
  }

  const passingFixtures: [string, string][] = [
    [
      "exact scratchChildEnv call",
      `import { spawnSync } from "node:child_process";
       import { scratchChildEnv } from "./scratch-root.ts";
       const gitEnv = scratchChildEnv(undefined, { ...process.env, FOO: "1" });
       spawnSync("git", ["rev-parse", "HEAD^{tree}"], { env: gitEnv });`,
    ],
    [
      "object whose last spread is scratchChildEnv",
      `import { spawnSync } from "node:child_process";
       import { scratchChildEnv } from "./scratch-root.ts";
       spawnSync("git", ["status"], { env: { FOO: "1", ...scratchChildEnv("/dir") } });`,
    ],
  ];
  for (const [label, snippet] of passingFixtures) {
    const found = scanSource("tooling/sample.ts", snippet);
    assert.equal(found.length, 1, `${label}: expected one child call`);
    assert.equal(found[0]?.usesHelper, true, `${label}: must pass helper verification`);
  }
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
