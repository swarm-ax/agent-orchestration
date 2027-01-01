import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { selectProcessTests } from "../select-process-tests.ts";
import { buildTestCliBundle, hasCheckoutPath, rewriteImportMeta } from "../test-cli-bundle.ts";
import { testCliEntry, UNBUNDLED_CLI_ENTRY } from "../test-cli-entry.ts";

const ENGINE_ROOT = resolve(import.meta.dirname, "../..");
const REPO_ROOT = dirname(ENGINE_ROOT);

void test("testCliEntry resolves default, kill switch, CI fallback, and missing override", () => {
  assert.equal(testCliEntry({}), UNBUNDLED_CLI_ENTRY);
  assert.equal(testCliEntry({ AO_TEST_CLI_ENTRY: "" }), UNBUNDLED_CLI_ENTRY);
  assert.equal(testCliEntry({ TEST_CLI_ENTRY: "" }), UNBUNDLED_CLI_ENTRY);
  assert.equal(
    testCliEntry({ TEST_CLI_ENTRY: UNBUNDLED_CLI_ENTRY, AO_TEST_CLI_ENTRY: "" }),
    UNBUNDLED_CLI_ENTRY,
  );
  assert.equal(testCliEntry({ TEST_CLI_ENTRY: UNBUNDLED_CLI_ENTRY }), resolve(UNBUNDLED_CLI_ENTRY));
  assert.equal(
    testCliEntry({ AO_TEST_CLI_ENTRY: UNBUNDLED_CLI_ENTRY }),
    resolve(UNBUNDLED_CLI_ENTRY),
  );
  assert.throws(
    () => testCliEntry({ AO_TEST_CLI_ENTRY: join(tmpdir(), "nonexistent-ao-cli-entry.mjs") }),
    /AO_TEST_CLI_ENTRY does not exist/u,
  );
  assert.throws(
    () => testCliEntry({ TEST_CLI_ENTRY: join(tmpdir(), "nonexistent-test-cli-entry.mjs") }),
    /TEST_CLI_ENTRY does not exist/u,
  );
});

void test("bundle tooling stays outside prod/native, triggers full process selection, and rejects dynamic import.meta", () => {
  for (const rel of [
    "engine/src/native.ts",
    "engine/src/cli.ts",
    "engine/src/slice-router/wire.ts",
    "engine/src/slice-router/wire-node.ts",
    "engine/tooling/engine-source-hash.ts",
  ]) {
    const content = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.equal(content.includes("AO_TEST_CLI_ENTRY"), false, rel);
    assert.equal(content.includes("TEST_CLI_ENTRY"), false, rel);
  }
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/typescript.yml"), "utf8");
  assert.match(workflow, /name: Build test CLI bundle/u);
  assert.match(workflow, /tooling\/test-cli-bundle\.ts --print-entry/u);
  assert.match(workflow, /TEST_CLI_ENTRY=%s/u);
  assert.doesNotMatch(workflow, /AO_TEST_CLI_ENTRY/u);
  assert.match(workflow, /\*build-test-cli/u);

  for (const changed of ["engine/tooling/test-cli-bundle.ts", "engine/tooling/test-cli-entry.ts"]) {
    const selected = selectProcessTests({
      event: "pull_request",
      changedPaths: [changed],
      repoRoot: REPO_ROOT,
    });
    assert.equal(selected.full, true, `${changed} must select the full process suite`);
  }

  const partialPipe = selectProcessTests({
    event: "pull_request",
    changedPaths: ["engine/src/pipe/step-runner.ts"],
    repoRoot: REPO_ROOT,
  });
  assert.equal(partialPipe.full, false);
  assert.ok(
    partialPipe.files.includes("tooling/tests/unbundled-cli-smoke.process.test.ts"),
    "partial PR selecting bundled CLI consumers must include unbundled-cli-smoke",
  );

  const fakeId = join(ENGINE_ROOT, "src/fake.ts");
  for (const snippet of [
    "export const m = import.meta;",
    'export const u = import.meta["url"];',
    "export const { url } = import.meta;",
    "export const { url } = import /* origin */.meta;",
    'export const r = import.meta.resolve("./input.txt");',
  ]) {
    assert.throws(
      () => rewriteImportMeta(snippet, fakeId, "../../../src/fake.ts", false, ENGINE_ROOT),
      /Unsupported/u,
      snippet,
    );
  }
});

void test("buildTestCliBundle isolates concurrent builds, resolves symlinked engine roots, and rejects --out-dir", async () => {
  const cacheRoot = join(ENGINE_ROOT, "node_modules/.cache");
  mkdirSync(cacheRoot, { recursive: true });
  const unrelated = mkdtempSync(join(cacheRoot, "ao-test-cli-keep-"));
  const keepFile = join(unrelated, "keep.txt");
  writeFileSync(keepFile, "preserve me\n", "utf8");
  const linkParent = mkdtempSync(join(tmpdir(), "ao-engine-link-"));
  const linkedEngine = join(linkParent, "nested/engine-link");
  mkdirSync(dirname(linkedEngine), { recursive: true });
  symlinkSync(ENGINE_ROOT, linkedEngine);
  const cliReject = spawnSync(
    process.execPath,
    [join(ENGINE_ROOT, "tooling/test-cli-bundle.ts"), "--out-dir", unrelated],
    { encoding: "utf8" },
  );
  assert.equal(cliReject.status, 1);
  assert.equal(readFileSync(keepFile, "utf8"), "preserve me\n");

  const [first, second] = await Promise.all([
    buildTestCliBundle({ engineRoot: ENGINE_ROOT }),
    buildTestCliBundle({ engineRoot: linkedEngine }),
  ]);
  try {
    assert.notEqual(first.outDir, second.outDir);
    assert.equal(existsSync(first.entry), true);
    assert.equal(existsSync(second.entry), true);
    assert.equal(second.outDir.startsWith(`${realpathSync(cacheRoot)}/`), true);
    assert.equal(readFileSync(keepFile, "utf8"), "preserve me\n");
  } finally {
    rmSync(unrelated, { recursive: true, force: true });
    rmSync(linkParent, { recursive: true, force: true });
    rmSync(first.outDir, { recursive: true, force: true });
    rmSync(second.outDir, { recursive: true, force: true });
  }
});

void test("rolldown test CLI bundle is isolated, leak-free, steering-safe, and matches src/cli.ts", async () => {
  const beforeStatus = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], {
    encoding: "utf8",
  });
  const built = await buildTestCliBundle({ engineRoot: ENGINE_ROOT });
  const scratch = mkdtempSync(join(tmpdir(), "ao-bundle-parity-"));
  try {
    assert.ok(built.outDir.startsWith(join(ENGINE_ROOT, "node_modules/.cache/")));
    assert.equal(statSync(built.outDir).mode & 0o777, 0o700);
    assert.equal(testCliEntry({ TEST_CLI_ENTRY: built.entry }), built.entry);
    assert.ok(built.files.includes("cli.mjs"));

    let sawNodeBuiltin = false;
    for (const file of built.files) {
      const content = readFileSync(join(built.outDir, file), "utf8");
      assert.equal(hasCheckoutPath(content, ENGINE_ROOT), false, `leaked checkout path in ${file}`);
      if (/from ["']node:sqlite["']/u.test(content)) sawNodeBuiltin = true;
    }
    assert.equal(sawNodeBuiltin, true, "expected external node:sqlite import in bundle");

    const afterStatus = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], {
      encoding: "utf8",
    });
    assert.equal(afterStatus, beforeStatus, "bundle build must not dirty git status");

    const shims = join(scratch, "shims");
    const boardHome = join(scratch, "board-home");
    mkdirSync(shims, { recursive: true });
    mkdirSync(boardHome, { recursive: true });
    const pyStub = join(shims, "python3");
    writeFileSync(pyStub, "#!/bin/sh\nexit 99\n");
    chmodSync(pyStub, 0o755);
    const boardRun = spawnSync(process.execPath, [built.entry, "board", "--json"], {
      cwd: boardHome,
      env: {
        HOME: boardHome,
        PATH: `${shims}:${dirname(process.execPath)}:/usr/bin:/bin`,
        LANG: "C.UTF-8",
        AO_ENGINE: "ts",
        TEST_CLI_ENTRY: built.entry,
      },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(boardRun.status, 0, boardRun.stderr);
    assert.equal(typeof JSON.parse(boardRun.stdout), "object");

    const cases: readonly { label: string; args: readonly string[]; input?: string }[] = [
      { label: "hook probe", args: ["hook", "probe"], input: '{"event":"probe"}' },
      {
        label: "classify (slice-a)",
        args: [
          "classify",
          "--size",
          "0",
          "--uncertainty",
          "0",
          "--deps",
          "0",
          "--consequences",
          "0",
          "--verification",
          "0",
          "--coordination",
          "0",
        ],
      },
      { label: "check (slice-c)", args: ["check"] },
      { label: "schema (ctx-cli)", args: ["schema", "ctx-show"] },
      { label: "pipe --help", args: ["pipe", "--help"] },
      {
        label: "--rpc",
        args: ["--rpc"],
        input: '{"jsonrpc":"2.0","id":7,"method":"unknown"}\n',
      },
    ];
    for (const [index, item] of cases.entries()) {
      const makeEnv = (tag: string): NodeJS.ProcessEnv => {
        const isolated = join(scratch, `home-${index}-${tag}`);
        mkdirSync(isolated, { recursive: true });
        return {
          ...process.env,
          HOME: isolated,
          XDG_CONFIG_HOME: join(isolated, "config"),
          XDG_STATE_HOME: join(isolated, "state"),
          XDG_CACHE_HOME: join(isolated, "cache"),
          AO_ENGINE: "ts",
          AO_NO_DAEMON: "1",
          AO_OFFLINE: "1",
        };
      };
      const bundled = spawnSync(process.execPath, [built.entry, ...item.args], {
        env: makeEnv("bundled"),
        input: item.input,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      const raw = spawnSync(process.execPath, [UNBUNDLED_CLI_ENTRY, ...item.args], {
        env: makeEnv("raw"),
        input: item.input,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.deepEqual(
        [bundled.status, bundled.stdout, bundled.stderr],
        [raw.status, raw.stdout, raw.stderr],
        `parity mismatch for ${item.label}`,
      );
    }
  } finally {
    rmSync(built.outDir, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
});
