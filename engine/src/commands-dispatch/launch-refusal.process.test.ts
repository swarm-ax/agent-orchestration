// Direct parity test for `finishLaunchRefusal` `no-offers` against Python (Part of #3611, #618).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { createBox } from "../../tooling/parity/select-journal-fixture.ts";
import { loadAssets } from "../core/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { finishLaunchRefusal } from "./launch-refusal.ts";

const NOW = "2026-11-20T21:00:00+00:00";
const SPEC = `role: implementer
title: fix orchard
repo: .
brief: brief.txt
rubric: { size: 1, uncertainty: 1, deps: 0, consequences: 0, verification: 1, coordination: 0 }
available: [codex:gpt-6-3-astra]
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

function parseLedger(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line.trim() !== "")
    .map((line) => {
      const row = JSON.parse(line) as Record<string, unknown>;
      delete row.idempotency_key;
      return row;
    });
}

await test("finishLaunchRefusal no-offers matches Python rc, stdout, stderr, ledger, digest, and cleanup", () => {
  const box = createBox({ rawLedger: "" });
  try {
    const specPath = join(box.work, "task.launch.yaml");
    const payloadPath = join(box.work, "task.payload.json");
    const gatesPath = `${box.ledger}.gates.json`;
    writeFileSync(box.env.assetsPath, BASE_ASSETS);
    writeFileSync(specPath, SPEC);
    writeFileSync(
      join(box.work, "brief.txt"),
      "GOAL: Fix it.\nCONTEXT / KNOWN FACTS: Three items.\nVERIFICATION: Run tests.\n",
    );

    // 1. Run Python's real `no-offers` path.
    writeFileSync(payloadPath, STALE);
    const pyCode = [
      "import argparse, sys",
      `sys.path.insert(0, ${JSON.stringify(skillFile("scripts"))})`,
      "import orch as core, orch_dispatch_launch as dl",
      "core._harness_offers = lambda _assets, _avail: []",
      `a = argparse.Namespace(cmd='launch', spec=${JSON.stringify(specPath)}, harness=None, available=None, out=None, run_id=None, resume=None, codex_profile=None, run_resume=None, check_brief=None, brief_role=None, print_brief=False, brief_output=None, assets=${JSON.stringify(box.env.assetsPath)}, catalog=None, ledger=None, now=${JSON.stringify(NOW)}, ref=None, plans_dir=None, exclude_provider=[], no_probe=True, conversation_language=None, full=False, paths=[])`,
      "sys.exit(dl.launch_cmd(core, a))",
    ].join("; ");
    let pyRc = 0;
    let pyStdout = "";
    let pyStderr = "";
    try {
      pyStdout = execFileSync("python3", ["-c", pyCode], {
        cwd: box.work,
        encoding: "utf8",
        env: { ...box.env.env, TZ: "UTC", AO_HOST_ID: "test-host" },
      });
    } catch (error) {
      const e = error as { status?: number; stdout?: string; stderr?: string };
      pyRc = e.status ?? -1;
      pyStdout = e.stdout ?? "";
      pyStderr = e.stderr ?? "";
    }
    const pyLedger = parseLedger(box.ledger);
    const pyGates = JSON.parse(readFileSync(gatesPath, "utf8")) as Record<string, unknown>;
    const pyPayloadExists = existsSync(payloadPath);

    // 2. Reset state and run TS `finishLaunchRefusal` against the exact same spec path.
    writeFileSync(box.ledger, "");
    rmSync(gatesPath, { force: true });
    rmSync(`${gatesPath}.lock.sqlite`, { force: true });
    rmSync(`${box.ledger}.write.lock.sqlite`, { force: true });
    writeFileSync(payloadPath, STALE);
    const loaded = loadAssets(box.env.assetsPath, (f) => readFileSync(f), true);
    assert.ok(loaded.ok);
    const parsed: Parameters<typeof finishLaunchRefusal>[1] = {
      harness: "",
      compiled: false,
      role: "implementer",
      title: "fix orchard",
      repo: ".",
      briefText: "",
      rubric: {
        size: 1,
        uncertainty: 1,
        deps: 0,
        consequences: 0,
        verification: 1,
        coordination: 0,
      },
      ladder: undefined,
      implementer: undefined,
      available: ["codex:gpt-6-3-astra"],
      workspace: { strategy: "root", present: true },
      caps: { maxEscalations: undefined, maxChildrenPerPool: undefined, budget: undefined },
      plan: undefined,
      multiItem: false,
    };
    const tsRes = finishLaunchRefusal(
      {
        kind: "no-offers",
        exitCode: 2,
        gateReason: "no-offers",
        action: "discover a model in a pool exposed by this harness and rerun launch",
        preNotes: [],
        notes: [],
      },
      parsed,
      specPath,
      { path: payloadPath, display: payloadPath },
      box.work,
      loaded.assets,
      new Map(),
      {
        cwd: box.work,
        assetsPath: box.env.assetsPath,
        repoRoot: box.work,
        env: { ...box.env.env, TZ: "UTC", AO_HOST_ID: "test-host" },
      },
      { clock: { stamp: NOW } },
    );
    assert.equal(tsRes.status, "handled");
    assert.equal(tsRes.exitCode, 2);
    assert.equal(tsRes.exitCode, pyRc);
    assert.equal(tsRes.stdout, pyStdout);
    assert.equal(tsRes.stderr, pyStderr);
    assert.deepEqual(parseLedger(box.ledger), pyLedger);
    assert.deepEqual(JSON.parse(readFileSync(gatesPath, "utf8")), pyGates);
    assert.equal(existsSync(payloadPath), pyPayloadExists);
    assert.equal(existsSync(payloadPath), false);
  } finally {
    rmSync(box.root, { recursive: true, force: true, maxRetries: 3 });
  }
});
