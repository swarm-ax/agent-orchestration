// The commands that act on a dated approval, on an engine where Python cannot answer: exit 97 is a
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import { createBox } from "../../tooling/parity/select-journal-fixture.ts";
// call left to Python. AO_TEST_NATIVE_BIN names the executable (CI passes the compiled binary);
// without it, src/native.ts runs on Node.
import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runOrchPython } from "../../tooling/python-oracle-worker.ts";
import { skillFile } from "../skill-dir.ts";
import { DOUBLE_SIGN, SHORT_FRACTION_SPACE, UNREADABLE } from "./approval-dates.fixture.ts";

const MODEL = "gpt-6-3-astra";
const NOW = "--now 2026-11-20T21:00:00+00:00";
const WORK = "--ref item-7 --complexity standard --risk low";
const OFFER = `--available codex:${MODEL}`;
const OVER = `codex:${MODEL}@high`;
const COMMANDS: Record<string, string> = {
  select: `select ${OFFER} --role implementer ${WORK} ${NOW}`,
  "select a reviewer": `select ${OFFER} --role reviewer --implementer claude-opus-5-5 ${WORK} ${NOW}`,
  "select --override": `select ${OFFER},claude:claude-sonnet-5-5 --override ${OVER} --reason trial --run-id trial ${WORK} ${NOW}`,
  "escalate --approved": `escalate ${OFFER},codex:gpt-6-2-sol --approved --to ${OVER} --current codex:gpt-6-2-sol@medium --cause rework --role implementer --run-id trial --repo-name orchard ${WORK} ${NOW}`,
  launch: `launch task.launch.yaml ${NOW}`,
  followups: `followups ${OFFER} ${NOW}`,
  check: `check ${NOW}`,
};
const FOLLOWUP = `followups:
  - kind: resume
    ref: pending-ref
    needs: T3
    recorded_at: 2026-11-19T00:00:00+00:00
`;
const SPEC = `role: implementer
title: fix orchard
repo: .
brief: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:${MODEL}]
workspace: { strategy: root }
`;
const nativeEntry = join(import.meta.dirname, "..", "native.ts");
const binary = process.env.AO_TEST_NATIVE_BIN;
const engine = binary === undefined ? [process.execPath, nativeEntry] : [binary];

type Answer = { exit: number | null; stdout: string; ledger: string; payload: boolean };

/** Runs one command in a new home whose only approvals are grants dated `until`. */
function answer(command: string, until: string | readonly string[], native: boolean): Answer {
  const box = createBox({ rawLedger: "" });
  try {
    writeFileSync(
      box.env.assetsPath,
      `version: 1
providers:
  - id: claude
    status: ok
  - id: codex
    status: ok
${command === "followups" ? FOLLOWUP : ""}preferences:
  approved_emergency:
${[until]
  .flat()
  .map((date) => `    - {target: ${MODEL}, until: "${date}"}\n`)
  .join("")}`,
    );
    writeFileSync(join(box.work, "task.launch.yaml"), SPEC);
    writeFileSync(
      join(box.work, "brief.txt"),
      "GOAL: Fix it.\nCONTEXT / KNOWN FACTS: Three items.\nVERIFICATION: Run tests.\n",
    );
    const args = (COMMANDS[command] ?? assert.fail(command)).split(" ");
    const bin = join(box.root, "bin");
    mkdirSync(bin);
    writeFileSync(join(bin, "python3"), "#!/bin/sh\nexit 97\n");
    chmodSync(join(bin, "python3"), 0o755);
    const env = { ...box.env.env, TZ: "UTC" };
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
      : runOrchPython(args, { cwd: box.work, env: { ...env, _AO_HANDED_OFF: "1" } });
    assert.ifError(run.error);
    return {
      exit: run.status,
      stdout: run.stdout.replaceAll(box.root, "$BOX"),
      ledger: readFileSync(box.ledger, "utf8"),
      payload: existsSync(join(box.work, "task.payload.json")),
    };
  } finally {
    rmSync(box.root, { recursive: true, force: true, maxRetries: 3 });
  }
}

const VALID = "2026-11-21T00:00:00Z";
for (const command of Object.keys(COMMANDS)) {
  await test(`native-safe: ${command} acts on a readable approval date as Python does`, () => {
    const native = answer(command, VALID, true);
    const python = answer(command, VALID, false);
    assert.equal(native.exit, 0, native.stdout);
    assert.deepEqual([native.exit, native.stdout], [python.exit, python.stdout]);
    assert.equal(native.payload, command === "launch");
  });
  await test(`native-safe: ${command} never grants on an unreadable approval date`, () => {
    for (const until of ["2026-11-21T00:00:00é+00:00", SHORT_FRACTION_SPACE, DOUBLE_SIGN]) {
      const native = answer(command, until, true);
      assert.equal(native.payload, false, until);
      if (native.exit === 97) {
        assert.deepEqual([native.stdout, native.ledger], ["", ""], until);
        continue;
      }
      const python = answer(command, until, false);
      assert.equal(native.exit, python.exit, `${until}\n${native.stdout}${python.stdout}`);
      // A native refusal of `launch` still lacks Python's notes and ledger row (#3611).
      if (command === "launch") continue;
      assert.equal(native.stdout, python.stdout, until);
      assert.equal(native.ledger === "", python.ledger === "", until);
    }
  });
}

await test("native-safe: no unreadable date grants an emergency model", () => {
  // `escalate` reads every spelling itself; `select` leaves compact dates to Python. On Node one
  // home holds them all, since approval-dates.process.test.ts reads each one there.
  const homes = binary === undefined ? [UNREADABLE] : UNREADABLE.map((until) => [until]);
  for (const until of homes) {
    const native = answer("escalate --approved", until, true);
    assert.equal(native.exit, 3, `${until.join(" ")}: ${native.stdout}`);
    assert.equal(native.ledger, "", until.join(" "));
  }
});
