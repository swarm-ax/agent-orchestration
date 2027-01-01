// The supervision entry built by scriptc answers `tick` as Node does for an in-progress item whose
// Threads cell is empty (`no-thread`): the native build once stopped there with exit 1, on a null
// written into a string slot. scriptc builds for the host with clang; without it on PATH the build
// cannot run, and the test is skipped with that reason.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

const engine = fileURLToPath(new URL("../..", import.meta.url));
const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));
const scriptc = join(engine, "node_modules", ".bin", "scriptc");
const NOW = "2026-12-21T10:00:00Z";
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

const PLAN = [
  "# p",
  "",
  "## Current state",
  "",
  "- Owner thread: owner-a",
  "",
  "| ID | Item | State | Needs owner | Threads |",
  "| --- | --- | --- | --- | --- |",
  "| I1 | work | in progress | no |  |",
  "",
].join("\n");

/** A fresh home with one plans dir holding the plan, and the `tick` arguments for it. */
function fresh(root: string, name: string): { home: string; args: string[] } {
  const home = join(root, name);
  mkdirSync(join(home, "plans"), { recursive: true });
  writeFileSync(join(home, "plans", "p.md"), PLAN);
  writeFileSync(join(home, "assets.yaml"), "preferences:\n  tick:\n    sources: local\n");
  const plans = ["--plans-dir", join(home, "plans"), "--assets", join(home, "assets.yaml")];
  return { home, args: ["tick", ...plans, "--now", NOW] };
}

void test("the native supervision build gives Node's no-thread answer for an empty Threads cell", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native entry here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native entry here");
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-native-"));
  const binary = join(root, "supervision");
  const env = {
    ...process.env,
    SCRIPTC_CHECKER_SERVER: "0",
    SCRIPTC_CODEGEN_SERVER: "0",
    SCRIPTC_STATE_DIR: join(root, "scriptc-state"),
    SCRIPTC_CACHE_DIR: join(root, "scriptc-cache"),
  };
  const build = spawnSync(
    scriptc,
    ["build", entry, "--node-islands", "off", "--strip", "--no-keep-llvm", "-o", binary],
    { encoding: "utf8", env, cwd: engine, timeout: 300_000 },
  );
  assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
  const node = fresh(root, "node");
  const native = fresh(root, "native");
  const options = (home: string) => ({
    encoding: "utf8" as const,
    env: { PATH: process.env.PATH ?? "", HOME: home },
    cwd: home,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  const expected = spawnSync(process.execPath, [entry, ...node.args], options(node.home));
  assert.equal(expected.status, 0, expected.stderr);
  assert.ok(expected.stdout.includes('"classification":"no-thread"'), expected.stdout);
  const got = spawnSync(binary, native.args, options(native.home));
  assert.equal(got.stderr, expected.stderr);
  assert.equal(got.status, 0);
  assert.equal(got.stdout, expected.stdout);
});
