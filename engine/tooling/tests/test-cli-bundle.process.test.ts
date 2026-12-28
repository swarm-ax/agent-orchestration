import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import process from "node:process";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { buildTestCliBundle, hasCheckoutPath } from "../test-cli-bundle.ts";
import { testCliEntry, UNBUNDLED_CLI_ENTRY } from "../test-cli-entry.ts";

const ENGINE_ROOT = resolve(fileURLToPath(new URL("../..", import.meta.url)));
const REPO_ROOT = dirname(ENGINE_ROOT);

void test("testCliEntry resolves default, explicit unbundled, existing bundle, and missing override", () => {
  assert.equal(testCliEntry({}), UNBUNDLED_CLI_ENTRY);
  assert.equal(testCliEntry({ AO_TEST_CLI_ENTRY: "" }), UNBUNDLED_CLI_ENTRY);
  assert.equal(
    testCliEntry({ AO_TEST_CLI_ENTRY: UNBUNDLED_CLI_ENTRY }),
    resolve(UNBUNDLED_CLI_ENTRY),
  );
  assert.throws(
    () => testCliEntry({ AO_TEST_CLI_ENTRY: join(tmpdir(), "nonexistent-ao-cli-entry.mjs") }),
    /AO_TEST_CLI_ENTRY does not exist/u,
  );
});

void test("AO_TEST_CLI_ENTRY stays outside production native/source-hash files and is wired in typescript.yml", () => {
  for (const rel of [
    "engine/src/native.ts",
    "engine/src/cli.ts",
    "engine/src/slice-router/wire.ts",
    "engine/src/slice-router/wire-node.ts",
    "engine/tooling/engine-source-hash.ts",
  ]) {
    const content = readFileSync(join(REPO_ROOT, rel), "utf8");
    assert.equal(
      content.includes("AO_TEST_CLI_ENTRY"),
      false,
      `${rel} must never reference AO_TEST_CLI_ENTRY`,
    );
  }
  const workflow = readFileSync(join(REPO_ROOT, ".github/workflows/typescript.yml"), "utf8");
  assert.match(workflow, /name: Build test CLI bundle/u);
  assert.match(workflow, /tooling\/test-cli-bundle\.ts --print-entry/u);
  assert.match(workflow, /AO_TEST_CLI_ENTRY=%s/u);
  assert.match(workflow, /\*build-test-cli/u);
});

void test("rolldown test CLI bundle is isolated, leak-free, keeps node:* external, and matches src/cli.ts", async () => {
  const beforeStatus = execFileSync("git", ["-C", REPO_ROOT, "status", "--porcelain"], {
    encoding: "utf8",
  });
  await assert.rejects(
    () => buildTestCliBundle({ engineRoot: ENGINE_ROOT, outDir: join(tmpdir(), "ao-outside-dir") }),
    /--out-dir must stay inside/u,
  );
  const built = await buildTestCliBundle({ engineRoot: ENGINE_ROOT });
  const scratch = mkdtempSync(join(tmpdir(), "ao-bundle-parity-"));
  try {
    assert.ok(built.outDir.startsWith(join(ENGINE_ROOT, "node_modules/.cache/")));
    assert.equal(statSync(built.outDir).mode & 0o777, 0o700);
    assert.equal(testCliEntry({ AO_TEST_CLI_ENTRY: built.entry }), built.entry);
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
        timeout: 60_000,
      });
      const raw = spawnSync(process.execPath, [UNBUNDLED_CLI_ENTRY, ...item.args], {
        env: makeEnv("raw"),
        input: item.input,
        encoding: "utf8",
        timeout: 60_000,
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
