import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { runOpsCommand } from "./entry.ts";

await test("check reports escalation and phase errors in Python order", () => {
  const home = mkdtempSync(join(tmpdir(), "check-escalation-"));
  try {
    const path = join(home, "assets.yaml");
    writeFileSync(
      path,
      "preferences:\n  escalation: {findings: 0, max: 4}\n  orchestrator: {max_escalations: 4, unflagged_findings: x, phase_effort: maybe}\n",
    );
    const result = runOpsCommand("check", ["--assets", path], {
      cwd: home,
      env: { HOME: home, PATH: "" },
    });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: 1,
      stderr: "",
      stdout:
        "error: assets preferences.orchestrator.max_escalations: bad value 4 (expected int 0..3)\n" +
        "error: assets preferences.orchestrator.unflagged_findings: bad value x (expected int >= 1)\n" +
        "error: assets preferences.orchestrator.phase_effort: bad value maybe (expected on|off)\n" +
        "error: assets preferences.escalation.findings: bad value 0 (expected int >= 1)\n" +
        "error: assets preferences.escalation.max: bad value 4 (expected int 0..3)\n" +
        "error: 5 problem(s); action: fix the entries above in catalog.yaml or assets.yaml and rerun check\n",
    });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

await test("valid, null, namespace and unsupported preference shapes", () => {
  const home = mkdtempSync(join(tmpdir(), "check-escalation-shapes-"));
  try {
    const path = join(home, "assets.yaml");
    const run = (body: string) => {
      writeFileSync(path, `preferences:\n  ${body}\n`);
      return runOpsCommand("check", ["--assets", path], {
        cwd: home,
        env: { HOME: home, PATH: "" },
      });
    };
    for (const body of [
      "escalation: {findings: 1, max: 0}\n  orchestrator: {max_escalations: 3, unflagged_findings: 1, phase_effort: on}",
      "escalation: {findings: null, max: null}\n  orchestrator: {max_escalations: null, unflagged_findings: null, phase_effort: null}",
      "escalation: null",
    ])
      assert.deepEqual(run(body), {
        status: "handled",
        exitCode: 0,
        stdout: "ok: catalog and assets valid\n",
        stderr: "",
      });
    assert.deepEqual(run("escalation: 3"), {
      status: "handled",
      exitCode: 1,
      stderr: "",
      stdout:
        "error: assets preferences.escalation: must be a map\n" +
        "error: 1 problem(s); action: fix the entries above in catalog.yaml or assets.yaml and rerun check\n",
    });
    assert.deepEqual(run("escalation: {findings: true}"), {
      status: "handled",
      exitCode: 1,
      stderr: "",
      stdout:
        "error: assets preferences.escalation.findings: bad value True (expected int >= 1)\n" +
        "error: 1 problem(s); action: fix the entries above in catalog.yaml or assets.yaml and rerun check\n",
    });
    for (const body of [
      "escalation: {max: 2.0}",
      "escalation: {max: [x]}",
      "orchestrator: 3",
      "escalation: {other: 1}",
      "escalation: {max: 9}\n  unknown_key: 1",
    ])
      assert.equal(run(body).status, "defer", body);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

await test("handled escalation preferences match Python", () => {
  const home = mkdtempSync(join(tmpdir(), "check-escalation-oracle-"));
  try {
    const path = join(home, "assets.yaml");
    const script = new URL(
      "../../../../skills/agent-orchestration/scripts/orch.py",
      import.meta.url,
    ).pathname;
    const cases = [
      "escalation: 3",
      "escalation: null",
      "escalation: {findings: 0, max: 4}",
      "escalation: {findings: false, max: -1}",
      "escalation: {findings: 2, max: 3}",
      "orchestrator: {max_escalations: true, unflagged_findings: -1, phase_effort: x}",
      "orchestrator: {max_escalations: 0, unflagged_findings: 1, phase_effort: off}",
      "escalation: {findings: null, max: null}",
      "escalation: {findings: 0}\n  orchestrator: {max_escalations: 4, phase_effort: false}",
      "escalation: {max: 9}\n  approved_emergency: [3]",
      "escalation: {max: 9}\n  approved_emergency: [claude-opus-5-5]",
      "escalation: {max: 9}\n  approved_emergency: [nonexistent-model]",
      "escalation: {max: 9}\n  approved_emergency: ['nowhere:*']",
    ];
    for (const body of cases) {
      writeFileSync(path, `preferences:\n  ${body}\n`);
      const env = {
        HOME: home,
        PATH: process.env.PATH ?? "/usr/bin:/bin",
        AO_ENGINE: "python",
        AO_ENGINE_INSTALL: "off",
        _AO_HANDED_OFF: "1",
      };
      const python = spawnSync("python3", ["-I", script, "check", "--assets", path], {
        cwd: home,
        env,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      assert.deepEqual(
        runOpsCommand("check", ["--assets", path], { cwd: home, env }),
        {
          status: "handled",
          exitCode: python.status,
          stdout: python.stdout,
          stderr: python.stderr,
        },
        body,
      );
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
