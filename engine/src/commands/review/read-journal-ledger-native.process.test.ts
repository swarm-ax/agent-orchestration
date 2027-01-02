// Verifies PR-J1 (`normStamp` in `tail-guard.ts` + `createLedgerRecorder` in `ledger-scan.ts`)
// in a real scriptc native binary, and `select --run-id` writing a receipt with bigint stamps
// on the executable named by `AO_TEST_NATIVE_BIN` (CI passes the compiled binary; without it,
// `src/native.ts` on Node).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { buildNativeProbe } from "../../../tooling/parity/native-probe.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runSelect } from "../../commands-routing/select.ts";

const engine = join(import.meta.dirname, "..", "..", "..");
const probe = join(engine, "tooling", "parity", "ledger-scan-native-probe.ts");
const nativeEntryPath = join(import.meta.dirname, "..", "..", "native.ts");
const nativeBin = process.env.AO_TEST_NATIVE_BIN;
const entry = nativeBin === undefined ? [process.execPath, nativeEntryPath] : [nativeBin];
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

void test("the native build verifies tail-guard normStamp and ledger-scan", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-ledger-scan-native-"));
  try {
    const binary = join(root, "ledger-scan-probe");
    const build = buildNativeProbe(engine, root, probe, binary);
    assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
    const stub = join(root, "no-python.sh");
    writeFileSync(stub, "#!/bin/sh\nexit 97\n");
    chmodSync(stub, 0o755);
    const native = spawnSync(binary, [root], {
      encoding: "utf8",
      env: { ...process.env, AO_PYTHON_CLI: stub },
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    assert.equal(native.stdout, "true\n", native.stderr);
    assert.equal(native.status, 0, native.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function createSelectFixture(
  t: TestContext,
  prefix: string,
  opts: { path?: string | undefined; baseDir?: string } = {},
): {
  root: string;
  work: string;
  assetsPath: string;
  selectLedger: string;
  env: Record<string, string | undefined>;
} {
  const root = mkdtempSync(join(opts.baseDir ?? tmpdir(), prefix));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  try {
    const home = join(root, "home");
    const work = join(root, "work");
    const skillDir = join(root, "skill");
    mkdirSync(home, { recursive: true });
    mkdirSync(work, { recursive: true });
    mkdirSync(join(skillDir, "scripts"), { recursive: true });
    mkdirSync(join(skillDir, "assets"), { recursive: true });

    const repoSkill = join(engine, "..", "skills", "agent-orchestration");
    copyFileSync(join(repoSkill, "catalog.yaml"), join(skillDir, "catalog.yaml"));
    copyFileSync(join(repoSkill, "SKILL.md"), join(skillDir, "SKILL.md"));
    copyFileSync(
      join(repoSkill, "assets", "assets.example.yaml"),
      join(skillDir, "assets", "assets.example.yaml"),
    );
    const stub = join(skillDir, "scripts", "orch.py");
    writeFileSync(stub, "#!/bin/sh\nexit 97\n");
    chmodSync(stub, 0o755);

    const assetsPath = join(home, "assets.yaml");
    const selectLedger = join(home, "ledger.jsonl");
    writeFileSync(assetsPath, ASSETS);
    writeFileSync(selectLedger, '{"event":"usage"}\n');

    const env: Record<string, string | undefined> = {
      PATH: "path" in opts ? opts.path : process.env.PATH,
      HOME: home,
      TMPDIR: root,
      XDG_STATE_HOME: join(home, "state"),
      XDG_CACHE_HOME: join(home, "cache"),
      AGENT_ORCHESTRATION_ASSETS: assetsPath,
      AO_HOST_ID: "native-probe",
      AO_PYTHON_CLI: stub,
      AO_ALLOW_PYTHON: "0",
    };

    const init = spawnSync("git", ["init", "-q"], { cwd: work, env, encoding: "utf8" });
    assert.equal(init.status, 0, init.stderr);
    const remote = spawnSync(
      "git",
      ["remote", "add", "origin", "https://github.com/acme/orchard.git"],
      { cwd: work, env, encoding: "utf8" },
    );
    assert.equal(remote.status, 0, remote.stderr);
    writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");

    return { root, work, assetsPath, selectLedger, env };
  } catch (err) {
    rmSync(root, { recursive: true, force: true });
    throw err;
  }
}

void test("createSelectFixture removes its temp directory when setup fails", (t) => {
  const baseDir = mkdtempSync(join(tmpdir(), "orch-select-fixture-cleanup-"));
  t.after(() => rmSync(baseDir, { recursive: true, force: true }));
  assert.throws(() => createSelectFixture(t, "orch-select-fail-", { path: "", baseDir }));
  assert.deepEqual(readdirSync(baseDir), []);
});

void test("native-safe: select --run-id writes receipt with bigint stamps without Python fallback", (t) => {
  const { work, selectLedger, env } = createSelectFixture(t, "orch-select-run-id-native-");
  const run = spawnSync(
    entry[0] ?? "",
    [
      ...entry.slice(1),
      "select",
      "--role",
      "reviewer",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--repo",
      "orchard",
      "--ref",
      "github.com/acme/orchard#101",
      "--run-id",
      "auto",
    ],
    { cwd: work, env, encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.ifError(run.error);
  assert.equal(run.status, 0, `${run.stdout}${run.stderr}`);
  assert.ok(
    readFileSync(selectLedger, "utf8").includes('"select-receipt"'),
    "select --run-id did not write select-receipt",
  );
});

void test("runSelect --run-id with short --ref #101 exercises selectRef and writes select-receipt", (t) => {
  const { work, assetsPath, selectLedger, env } = createSelectFixture(t, "orch-select-short-ref-");
  const sel = runSelect(
    [
      "--role",
      "reviewer",
      "--available",
      "claude:claude-opus-5-5,codex:gpt-6-2-sol",
      "--implementer",
      "claude-opus-5-5",
      "--complexity",
      "standard",
      "--risk",
      "low",
      "--repo",
      "orchard",
      "--ref",
      "#101",
      "--run-id",
      "auto",
    ],
    { cwd: work, assetsPath, repoRoot: work, env },
  );
  assert.equal(sel.kind, "handled", JSON.stringify(sel));
  assert.equal(sel.exitCode, 0, JSON.stringify(sel));
  assert.ok(
    readFileSync(selectLedger, "utf8").includes('"select-receipt"'),
    "select --run-id did not write select-receipt",
  );
});
