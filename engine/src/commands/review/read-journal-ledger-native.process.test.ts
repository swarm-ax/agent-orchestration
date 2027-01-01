// Verifies PR-J1 (`normStamp` in `tail-guard.ts` + `createLedgerRecorder` in `ledger-scan.ts`)
// in a real scriptc native binary, including `select --run-id` writing a receipt with bigint stamps.

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { buildNativeProbe } from "../../../tooling/parity/native-probe.ts";
import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";

const engine = fileURLToPath(new URL("../../..", import.meta.url));
const probe = join(engine, "tooling", "parity", "ledger-scan-native-probe.ts");
const CLANG = spawnSync("sh", ["-c", "command -v clang"]).status === 0;

void test("the native build writes select --run-id receipt with bigint stamps and verifies ledger-scan", (t) => {
  // capability: clang is not on PATH, so scriptc cannot build the native probe here
  if (!CLANG) return t.skip("clang is not on PATH, so scriptc cannot build the native probe here");
  const root = mkdtempSync(join(tmpdir(), "orch-ledger-scan-native-"));
  try {
    const binary = join(root, "ledger-scan-probe");
    const build = buildNativeProbe(engine, root, probe, binary);
    assert.equal(build.status, 0, `${build.stdout}${build.stderr}`);
    const skillDir = join(root, "skill");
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
