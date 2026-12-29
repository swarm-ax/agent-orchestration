// Parity table for `operator-turn --ttl-seconds` (Part of #618) and lock-release check.
// Expected values come from probing real `orch.py operator-turn acquire --ttl-seconds <val>`;
// no Python process is required at test time.
import assert from "node:assert/strict";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { runOpsCommand } from "./entry.ts";

const NOW = "2026-12-21T10:00:00Z";
const NOW_MS = Date.parse(NOW);

function inDir<T>(work: (dir: string) => T): T {
  const dir = mkdtempSync(join(tmpdir(), "op-turn-ttl-"));
  try {
    return work(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

type Expected =
  | { kind: "ok"; seconds: number }
  | { kind: "usage"; exitCode: 1; contains: string }
  | { kind: "defer" };

const CASES: readonly (readonly [string | undefined, Expected])[] = [
  [undefined, { kind: "ok", seconds: 900 }],
  ["1", { kind: "ok", seconds: 1 }],
  ["60", { kind: "ok", seconds: 60 }],
  ["86400", { kind: "ok", seconds: 86400 }],
  ["00000060", { kind: "ok", seconds: 60 }],
  ["0", { kind: "usage", exitCode: 1, contains: "--ttl-seconds must be 1..86400" }],
  ["86401", { kind: "usage", exitCode: 1, contains: "--ttl-seconds must be 1..86400" }],
  ["9".repeat(40), { kind: "usage", exitCode: 1, contains: "--ttl-seconds must be 1..86400" }],
  // Forms outside ^[0-9]+\Z defer to Python argparse / _turn_ttl (exact args intact, no output).
  ["-1", { kind: "defer" }],
  ["1.5", { kind: "defer" }],
  ["1e2", { kind: "defer" }],
  ["0x10", { kind: "defer" }],
  [" 60 ", { kind: "defer" }],
  ["+60", { kind: "defer" }],
  ["6_0", { kind: "defer" }],
  ["\uFF16\uFF10", { kind: "defer" }],
  ["", { kind: "defer" }],
  ["true", { kind: "defer" }],
  ["abc", { kind: "defer" }],
];

await test("operator-turn acquire --ttl-seconds matches probed Python parity table", () => {
  for (const [value, expected] of CASES) {
    inDir((dir) => {
      const stateDir = join(dir, "state");
      const args = [
        "acquire",
        "--resource",
        "r",
        "--owner",
        "o",
        "--operation",
        "op",
        "--state-dir",
        stateDir,
        "--now",
        NOW,
        "--json",
        ...(value === undefined ? [] : ["--ttl-seconds", value]),
      ];
      const got = runOpsCommand("operator-turn", args, { cwd: dir, env: { HOME: dir } });
      const label = JSON.stringify(value);
      if (expected.kind === "defer") {
        assert.equal(got.status, "defer", `expected defer for ${label}`);
        return;
      }
      assert.equal(got.status, "handled", `expected handled for ${label}`);
      if (expected.kind === "usage") {
        assert.equal(got.exitCode, expected.exitCode, `exitCode for ${label}`);
        assert.ok(got.stdout.includes(expected.contains), `message for ${label}: ${got.stdout}`);
        return;
      }
      assert.equal(got.exitCode, 0, `exitCode for ${label}: ${got.stdout}`);
      const parsed = JSON.parse(got.stdout) as { data: { expires_at: string } };
      assert.equal(
        Date.parse(parsed.data.expires_at) - NOW_MS,
        expected.seconds * 1000,
        `expires_at delta for ${label}`,
      );
    });
  }
});

await test("two fast operator-turn calls hold no OS lock between them", () => {
  inDir((dir) => {
    const stateDir = join(dir, "state");
    const base = ["--resource", "r", "--state-dir", stateDir, "--now", NOW, "--json"];
    const acq = runOpsCommand(
      "operator-turn",
      ["acquire", "--owner", "o", "--operation", "op", ...base],
      { cwd: dir, env: { HOME: dir } },
    );
    assert.equal(acq.status, "handled");
    assert.equal(acq.exitCode, 0);
    const token = (JSON.parse(acq.stdout) as { data: { token: string } }).data.token;

    const lockName = readdirSync(stateDir).find((name) => name.endsWith(".json.lock.sqlite"));
    assert.ok(lockName !== undefined, "expected *.json.lock.sqlite file");
    const held = tryLockDb(join(stateDir, lockName));
    try {
      assert.ok(held !== undefined, "lock must be free immediately after acquire");
    } finally {
      held?.release();
    }

    const ver = runOpsCommand("operator-turn", ["verify", "--token", token, ...base], {
      cwd: dir,
      env: { HOME: dir },
    });
    assert.equal(ver.status, "handled");
    assert.equal(ver.exitCode, 0);
    const rel = runOpsCommand(
      "operator-turn",
      ["release", "--token", token, "--outcome", "ok", ...base],
      { cwd: dir, env: { HOME: dir } },
    );
    assert.equal(rel.status, "handled");
    assert.equal(rel.exitCode, 0);
  });
});
