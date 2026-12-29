// Autonomous contract tests for the four native prod-check hold writers (#618).
// Expected stdout, exit codes, ledger rows, and gate index entries are frozen inline from orch.py.
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { dispatchSliceC } from "./slice-c.ts";

const NOW = "2026-12-25T12:00:00+00:00";
const REF = "demo/item-36d66b596b932c8760a1e6d3";
const KEY = `prod-check:${REF}`;
const PROD = "- Prod: host-a\n";
const BASE = ["--target", "host-a", "--now", NOW];

type HoldSpec = {
  reason: "pending-land" | "observation-window" | "prod-approval" | "prod-policy";
  policy: string;
  args: string[];
  action: (root: string) => string;
  inputs: string | null;
  grants: Record<string, boolean>;
  changedPolicy?: string;
  changedArgs: string[];
  passPolicy: string;
  passArgs: string[];
  resolvedReason: string;
};

const holds: HoldSpec[] = [
  {
    reason: "pending-land",
    policy: PROD,
    args: BASE,
    action: () => "action: wait for the carrying PR to land or record an explicit plan exception\n",
    inputs: "7496bccd177318cc9b57515427a00cd6017fe959083677594ea48ead1ddb4bdd",
    grants: {},
    changedPolicy: "- Prod: host-a; host-b\n",
    changedArgs: BASE,
    passPolicy: PROD,
    passArgs: [...BASE, "--plan-exception"],
    resolvedReason: "resolved-exception",
  },
  {
    reason: "observation-window",
    policy: PROD,
    args: [...BASE, "--plan-exception", "--observation-until", "2026-12-25T10:00:00.123-03:00"],
    action: () =>
      "action: observe until 2026-12-25T10:00:00-03:00 or ask the owner to shorten the window\n",
    inputs: "13b497e30e60c3d0a9c1429b7ae125a1ac614b4cbefae332734923cb521a1c6b",
    grants: { exception: true },
    changedArgs: [
      ...BASE,
      "--plan-exception",
      "--active-incident",
      "INC-1",
      "--observation-until",
      "2026-12-25T10:00:00.123-03:00",
    ],
    passPolicy: PROD,
    passArgs: [
      ...BASE,
      "--plan-exception",
      "--window-approved",
      "--observation-until",
      "2026-12-25T10:00:00.123-03:00",
    ],
    resolvedReason: "resolved-override",
  },
  {
    reason: "prod-approval",
    policy: PROD + "- Prod-changes: ask\n",
    args: [...BASE, "--plan-exception"],
    action: () => "action: ask the owner to authorize the production change\n",
    inputs: "492ab2536eb596310410fae55e09ab8d5e5464ed2a1193d188dab1109b3fa206",
    grants: { exception: true },
    changedArgs: [...BASE, "--plan-exception", "--active-incident", "INC-2"],
    passPolicy: PROD + "- Prod-changes: ask\n",
    passArgs: [...BASE, "--plan-exception", "--change-approved"],
    resolvedReason: "resolved-override",
  },
  {
    reason: "prod-policy",
    policy: PROD + "- Prod: repeated\n",
    args: BASE,
    action: (root) =>
      `action: repair repo policy with orch.py policy --check --repo-dir ${root} before classifying this target\n`,
    inputs: null,
    grants: {},
    changedPolicy: PROD,
    changedArgs: BASE,
    passPolicy: PROD,
    passArgs: [...BASE, "--plan-exception"],
    resolvedReason: "resolved-exception",
  },
];

function makeContext(cwd: string, assetsPath: string) {
  return {
    cwd,
    assetsPath,
    route: {
      assets: { preferences: { runtime: { engine: "ts" } } },
      env: {
        HOME: cwd,
        PATH: process.env.PATH,
        AGENT_ORCHESTRATION_ASSETS: assetsPath,
        PYTHONDONTWRITEBYTECODE: "1",
        AO_HOST_ID: "test-host",
        TZ: "UTC",
        LANG: "C.UTF-8",
      },
      nativeAvailable: true,
      nodeAvailable: true,
    },
  };
}

function readRows(ledger: string): Record<string, unknown>[] {
  return readFileSync(ledger, "utf8")
    .trim()
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function writePolicy(root: string, policy: string): void {
  writeFileSync(join(root, "AGENTS.md"), "## Orchestration\n- Repo-name: demo\n" + policy);
}

for (const spec of holds) {
  await test(`prod-check ${spec.reason} hold writes once, deduplicates, tracks input changes, and resolves`, () => {
    const root = mkdtempSync(join(tmpdir(), `prod-hold-${spec.reason}-`));
    try {
      const assetsPath = join(root, "assets.yaml");
      const ledger = join(root, "ledger.jsonl");
      const index = ledger + ".gates.json";
      writeFileSync(assetsPath, "version: 1\n");
      writePolicy(root, spec.policy);
      const ctx = makeContext(root, assetsPath);

      const first = dispatchSliceC("prod-check", [...spec.args], ctx);
      assert.deepEqual(first, {
        status: "handled",
        exitCode: 3,
        stdout: spec.action(root),
        stderr: "",
      });

      const firstRows = readRows(ledger);
      assert.equal(firstRows.length, 1);
      const row = firstRows[0] ?? {};
      assert.equal(row.event, "gate");
      assert.equal(row.gate, "prod-check");
      assert.equal(row.ref, REF);
      assert.equal(row.reason, spec.reason);
      assert.equal(row.ts, NOW);
      assert.equal(row.component, "skill:agent-orchestration");
      assert.equal(row.host_id, "test-host");
      assert.equal(typeof row.idempotency_key, "string");
      assert.equal(typeof row.skill_version, "string");

      const expectedIndex =
        JSON.stringify({
          [KEY]: {
            gate: "prod-check",
            ref: REF,
            reason: spec.reason,
            inputs: spec.inputs,
            grants: spec.grants,
            retry_after: null,
            followups: [],
          },
        }) + "\n";
      assert.equal(readFileSync(index, "utf8"), expectedIndex);

      // Repeating the exact same call must not append a second row.
      const repeat = dispatchSliceC("prod-check", [...spec.args], ctx);
      assert.deepEqual(repeat, first);
      assert.equal(readRows(ledger).length, 1);
      assert.equal(readFileSync(index, "utf8"), expectedIndex);

      // Changing an input (or policy for prod-policy) appends a new row.
      if (spec.changedPolicy !== undefined) writePolicy(root, spec.changedPolicy);
      const changed = dispatchSliceC("prod-check", [...spec.changedArgs], ctx);
      assert.deepEqual(changed, {
        status: "handled",
        exitCode: 3,
        stdout: changed.status === "handled" ? changed.stdout : "",
        stderr: "",
      });
      const changedRows = readRows(ledger);
      assert.equal(changedRows.length, 2);
      assert.equal(
        changedRows[1]?.reason,
        spec.reason === "prod-policy" ? "pending-land" : spec.reason,
      );

      // A later passing call resolves the hold and removes the pending index file.
      writePolicy(root, spec.passPolicy);
      const passed = dispatchSliceC("prod-check", [...spec.passArgs], ctx);
      assert.equal(passed.status, "handled");
      assert.equal(passed.exitCode, 0);
      const finalRows = readRows(ledger);
      assert.equal(finalRows.length, 3);
      assert.equal(finalRows[2]?.reason, spec.resolvedReason);
      assert.equal(existsSync(index), false);
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  });
}

await test("prod-check hold still defers on an unreadable gate index without mutating files", () => {
  const root = mkdtempSync(join(tmpdir(), "prod-hold-unreadable-"));
  try {
    const assetsPath = join(root, "assets.yaml");
    const ledger = join(root, "ledger.jsonl");
    const index = ledger + ".gates.json";
    writeFileSync(assetsPath, "version: 1\n");
    writePolicy(root, PROD);
    writeFileSync(index, "{}");
    chmodSync(index, 0);
    const args = [...BASE];
    const actual = dispatchSliceC("prod-check", args, makeContext(root, assetsPath));
    chmodSync(index, 0o600);
    assert.deepEqual(args, BASE);
    assert.equal(actual.status, "defer");
    assert.equal(existsSync(ledger), false);
    assert.equal(readFileSync(index, "utf8"), "{}");
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
