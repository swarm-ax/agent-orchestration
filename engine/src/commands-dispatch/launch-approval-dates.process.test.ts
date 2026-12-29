// Differential tests for `orch launch` refusals across all 33 unreadable approval dates in
// `approval-dates.fixture.ts` (Part of #3611, #618), `no-dispatchable-model` variants, and
// `no-offers` (stale payload cleanup, gate ledger row, digest, stdout/stderr/rc parity).
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createBox } from "../../tooling/parity/select-journal-fixture.ts";
import { PROCESS_HANG_TIMEOUT_MS, spawnSync } from "../../tooling/process-timeout.fixture.ts";
import { runOrchPython } from "../../tooling/python-oracle-worker.ts";
import { UNREADABLE } from "../reviewer-selection/approval-dates.fixture.ts";
import { skillFile } from "../skill-dir.ts";

const MODEL = "gpt-6-3-astra";
const NOW = "2026-11-20T21:00:00+00:00";
const SPEC = `role: implementer
title: fix orchard
repo: .
brief: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:${MODEL}]
workspace: { strategy: root }
`;
const BASE_ASSETS = `version: 1
providers:
  - id: claude
    status: ok
  - id: codex
    status: ok
`;
const STALE = '{"modelSelection":{},"clientRequestId":"stale-id"}\n';
const nativeEntry = join(import.meta.dirname, "..", "native.ts");
const binary = process.env.AO_TEST_NATIVE_BIN;
const engine = binary === undefined ? [process.execPath, nativeEntry] : [binary];

type RunResult = {
  rc: number | null;
  stdout: string;
  stderr: string;
  ledger: Array<Record<string, unknown>>;
  gates: Record<string, unknown> | undefined;
  payloadExists: boolean;
};

function parseLedger(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  const text = readFileSync(path, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      delete row.idempotency_key;
      return row;
    });
}

function resetState(box: ReturnType<typeof createBox>, stalePayload: boolean): void {
  const payloadPath = join(box.work, "task.payload.json");
  writeFileSync(box.ledger, "");
  rmSync(`${box.ledger}.gates.json`, { force: true });
  rmSync(`${box.ledger}.gates.json.lock.sqlite`, { force: true });
  rmSync(`${box.ledger}.write.lock.sqlite`, { force: true });
  if (stalePayload) writeFileSync(payloadPath, STALE);
  else rmSync(payloadPath, { force: true });
}

function runInBox(
  box: ReturnType<typeof createBox>,
  native: boolean,
  args: readonly string[],
): RunResult {
  const bin = join(box.root, "bin");
  if (!existsSync(bin)) {
    mkdirSync(bin);
    writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 97\n");
    chmodSync(join(bin, "python3"), 0o755);
  }
  const env = { ...box.env.env, TZ: "UTC", AO_HOST_ID: "test-host" };
  const run = native
    ? spawnSync(engine[0] ?? "", [...engine.slice(1), ...args], {
        cwd: box.work,
        env: {
          ...env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          AO_ENGINE: "ts",
          AO_PYTHON_CLI: skillFile("scripts/orch.py"),
        },
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      })
    : runOrchPython([...args], { cwd: box.work, env: { ...env, _AO_HANDED_OFF: "1" } });
  assert.ifError(run.error);
  const gatesPath = `${box.ledger}.gates.json`;
  const gates = existsSync(gatesPath)
    ? (JSON.parse(readFileSync(gatesPath, "utf8")) as Record<string, unknown>)
    : undefined;
  return {
    rc: run.status,
    stdout: run.stdout.replaceAll(box.root, "$BOX"),
    stderr: run.stderr.replaceAll(box.root, "$BOX"),
    ledger: parseLedger(box.ledger),
    gates,
    payloadExists: existsSync(join(box.work, "task.payload.json")),
  };
}

function runPair(
  until: string,
  options?: {
    stalePayload?: boolean;
    assetsYaml?: string;
    specYaml?: string;
    extraArgs?: readonly string[];
  },
): { native: RunResult; python: RunResult | undefined } {
  const box = createBox({ rawLedger: "" });
  try {
    const assets =
      options?.assetsYaml ??
      `${BASE_ASSETS}preferences:
  approved_emergency:
    - {target: ${MODEL}, until: "${until}"}
`;
    writeFileSync(box.env.assetsPath, assets);
    writeFileSync(join(box.work, "task.launch.yaml"), options?.specYaml ?? SPEC);
    writeFileSync(
      join(box.work, "brief.txt"),
      "GOAL: Fix it.\nCONTEXT / KNOWN FACTS: Three items.\nVERIFICATION: Run tests.\n",
    );
    const args = ["launch", "task.launch.yaml", "--now", NOW, ...(options?.extraArgs ?? [])];
    const stale = options?.stalePayload === true;
    resetState(box, stale);
    const native = runInBox(box, true, args);
    if (native.rc === 97) return { native, python: undefined };
    resetState(box, stale);
    const python = runInBox(box, false, args);
    return { native, python };
  } finally {
    rmSync(box.root, { recursive: true, force: true, maxRetries: 3 });
  }
}

function assertGateParity(native: RunResult, python: RunResult, label: string): void {
  assert.equal(native.rc, python.rc, `${label}: rc`);
  assert.equal(native.stdout, python.stdout, `${label}: stdout`);
  assert.equal(native.stderr, python.stderr, `${label}: stderr`);
  assert.deepEqual(native.ledger, python.ledger, `${label}: ledger`);
  assert.deepEqual(native.gates, python.gates, `${label}: gates index`);
  assert.equal(native.payloadExists, python.payloadExists, `${label}: stale payload cleanup`);
  assert.equal(native.payloadExists, false, `${label}: stale payload must be removed`);
}

await test("launch no-dispatchable-model matches Python across all 33 unreadable approval dates", () => {
  assert.equal(UNREADABLE.length, 33);
  const counts = { equal: 0, deferred: 0, diff: 0 };
  const failures: string[] = [];
  for (let i = 0; i < UNREADABLE.length; i += 1) {
    const until = UNREADABLE[i] ?? "";
    const { native, python } = runPair(until, { stalePayload: true });
    if (python === undefined) {
      assert.equal(native.rc, 97, `bad${i} (${until}) defer rc`);
      assert.equal(native.stdout, "", `bad${i} (${until}) defer stdout`);
      assert.equal(native.stderr, "", `bad${i} (${until}) defer stderr`);
      assert.equal(native.ledger.length, 0, `bad${i} (${until}) defer ledger`);
      assert.equal(native.gates, undefined, `bad${i} (${until}) defer gates`);
      assert.equal(native.payloadExists, true, `bad${i} (${until}) defer left stale payload`);
      counts.deferred += 1;
      continue;
    }
    try {
      assertGateParity(native, python, `bad${i} (${until})`);
      counts.equal += 1;
    } catch (error) {
      counts.diff += 1;
      failures.push(
        `bad${i} (${until}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  assert.equal(counts.diff, 0, `mismatches (${counts.diff}/33):\n${failures.join("\n")}`);
  assert.equal(counts.equal, 17);
  assert.equal(counts.deferred, 16);
});

await test("launch no-dispatchable-model matches Python for below-tier and defers excluded-all", () => {
  const specLow = SPEC.replace(
    "rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }",
    "rubric: { size: 2, uncertainty: 2, deps: 2, consequences: 2, verification: 2, coordination: 0 }",
  ).replace(`available: [codex:${MODEL}]`, "available: [codex:gpt-6-luna]");
  const specOrch = SPEC.replace("role: implementer", "role: orchestrator").replace(
    "coordination: 0",
    "coordination: 1",
  );
  const cases = [
    { name: "below-tier", specYaml: specLow, extraArgs: [], expectDefer: false },
    {
      name: "exclude-all",
      specYaml: SPEC,
      extraArgs: ["--exclude-provider", "codex"],
      expectDefer: true,
    },
    {
      name: "orch-exclude",
      specYaml: specOrch,
      extraArgs: ["--exclude-provider", "codex"],
      expectDefer: true,
    },
  ];
  for (const c of cases) {
    const { native, python } = runPair("", {
      assetsYaml: BASE_ASSETS,
      stalePayload: true,
      specYaml: c.specYaml,
      extraArgs: c.extraArgs,
    });
    if (c.expectDefer) {
      assert.equal(native.rc, 97, `${c.name}: expected clean defer, got ${native.rc}`);
      assert.equal(native.stdout, "");
      assert.equal(native.stderr, "");
      assert.equal(native.ledger.length, 0);
      assert.equal(native.gates, undefined);
      assert.equal(native.payloadExists, true);
      continue;
    }
    assert.ok(python !== undefined, `${c.name}: expected native handling`);
    assert.equal(native.rc, 3, `${c.name}: expected native exit 3, got ${native.rc}`);
    assertGateParity(native, python, c.name);
  }
});

await test("launch no-offers defers cleanly when harness allowlist filters every offer", () => {
  const assets = `${BASE_ASSETS}harnesses:
  t3:
    providers:
      claude: {}
`;
  const { native } = runPair("", {
    assetsYaml: assets,
    stalePayload: true,
    extraArgs: ["--harness", "t3"],
  });
  assert.equal(native.rc, 97);
  assert.equal(native.stdout, "");
  assert.equal(native.stderr, "");
  assert.equal(native.ledger.length, 0);
  assert.equal(native.gates, undefined);
  assert.equal(native.payloadExists, true);
});

await test("F2: invalid UTF-8 payload is preserved byte-for-byte like Python", () => {
  const box = createBox({ rawLedger: "" });
  try {
    writeFileSync(
      box.env.assetsPath,
      `${BASE_ASSETS}preferences:\n  approved_emergency:\n    - {target: ${MODEL}, until: "${UNREADABLE[0]}"}\n`,
    );
    writeFileSync(join(box.work, "task.launch.yaml"), SPEC);
    writeFileSync(
      join(box.work, "brief.txt"),
      "GOAL: Fix it.\nCONTEXT / KNOWN FACTS: Three items.\nVERIFICATION: Run tests.\n",
    );
    const badBytes = Buffer.concat([
      Buffer.from('{"modelSelection":{},"clientRequestId":"'),
      Buffer.from([0xff]),
      Buffer.from('"}'),
    ]);
    const payloadPath = join(box.work, "task.payload.json");
    const args = ["launch", "task.launch.yaml", "--now", NOW];
    resetState(box, false);
    writeFileSync(payloadPath, badBytes);
    const native = runInBox(box, true, args);
    const nativeBytes = existsSync(payloadPath) ? readFileSync(payloadPath) : undefined;
    resetState(box, false);
    writeFileSync(payloadPath, badBytes);
    const python = runInBox(box, false, args);
    const pythonBytes = existsSync(payloadPath) ? readFileSync(payloadPath) : undefined;
    assert.equal(native.rc, python.rc, "rc");
    assert.equal(native.stdout, python.stdout, "stdout");
    assert.equal(native.stderr, python.stderr, "stderr");
    assert.deepEqual(native.ledger, python.ledger, "ledger");
    assert.deepEqual(native.gates, python.gates, "gates");
    assert.equal(native.payloadExists, true, "native must preserve invalid UTF-8 payload");
    assert.equal(python.payloadExists, true, "python must preserve invalid UTF-8 payload");
    assert.deepEqual(nativeBytes, badBytes);
    assert.deepEqual(pythonBytes, badBytes);
  } finally {
    rmSync(box.root, { recursive: true, force: true, maxRetries: 3 });
  }
});

await test("F3: subdirectory .agents/orchestration.md Repo-name sets gate key like Python", () => {
  const box = createBox({ rawLedger: "" });
  try {
    mkdirSync(join(box.work, "sub", ".agents"), { recursive: true });
    writeFileSync(join(box.work, "sub", ".agents", "orchestration.md"), "- Repo-name: inner\n");
    writeFileSync(
      box.env.assetsPath,
      `${BASE_ASSETS}preferences:\n  approved_emergency:\n    - {target: ${MODEL}, until: "${UNREADABLE[0]}"}\n`,
    );
    writeFileSync(join(box.work, "task.launch.yaml"), SPEC.replace("repo: .", "repo: sub"));
    writeFileSync(
      join(box.work, "brief.txt"),
      "GOAL: Fix it.\nCONTEXT / KNOWN FACTS: Three items.\nVERIFICATION: Run tests.\n",
    );
    const args = ["launch", "task.launch.yaml", "--now", NOW];
    resetState(box, true);
    const native = runInBox(box, true, args);
    resetState(box, true);
    const python = runInBox(box, false, args);
    assertGateParity(native, python, "sub repo");
    assert.ok(
      Object.keys(native.gates ?? {}).some((key) => key.startsWith("launch:inner/")),
      `expected launch:inner/ gate key, got ${Object.keys(native.gates ?? {}).join(", ")}`,
    );
    // Without its own policy, a subdirectory falls back to the Git root Repo-name.
    rmSync(join(box.work, "sub", ".agents", "orchestration.md"));
    resetState(box, true);
    const nativeFallback = runInBox(box, true, args);
    resetState(box, true);
    const pythonFallback = runInBox(box, false, args);
    assertGateParity(nativeFallback, pythonFallback, "sub fallback repo");
    assert.ok(
      Object.keys(nativeFallback.gates ?? {}).some((key) => key.startsWith("launch:orchard/")),
      `expected launch:orchard/ gate key, got ${Object.keys(nativeFallback.gates ?? {}).join(", ")}`,
    );
  } finally {
    rmSync(box.root, { recursive: true, force: true, maxRetries: 3 });
  }
});
