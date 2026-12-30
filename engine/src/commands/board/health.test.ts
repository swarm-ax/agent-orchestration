import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { runBoard, type BoardCommandResult } from "./entry.ts";

const SHA = "a".repeat(64);
const record = (extra: Record<string, unknown> = {}): string =>
  JSON.stringify({
    schema: 1,
    status: "installed",
    engine: "native",
    reason: null,
    version: "0.144.0",
    target: "linux-x64-gnu",
    sha256: SHA,
    updated_at: "2026-12-22T10:00:00.000Z",
    ...extra,
  });

// A quiet host (no assets, plans or ledger) with its cache directory in the sandbox.
function board(health: string | undefined, argv: string[] = []): BoardCommandResult {
  const dir = mkdtempSync(join(tmpdir(), "board-health-"));
  try {
    const home = join(dir, "home");
    const cache = join(dir, "cache");
    mkdirSync(home);
    mkdirSync(cache);
    if (health !== undefined) writeFileSync(join(cache, "native.health.json"), health);
    const env = { HOME: home, PATH: process.env.PATH ?? "", AO_BIN_CACHE_DIR: cache };
    return runBoard(argv, { cwd: dir, assetsPath: join(home, "assets.yaml"), home, env });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function stderrOf(result: BoardCommandResult): string {
  if (result.status !== "handled") throw new Error(`deferred: ${result.reason}`);
  return result.stderr;
}

void test("without a health record the report is the oracle's, with nothing on stderr", () => {
  assert.equal(stderrOf(board(undefined)), "");
});

void test("an installed record adds one stderr note and leaves stdout and the exit code alone", () => {
  const plain = board(undefined);
  const noted = board(record());
  assert.equal(
    stderrOf(noted),
    "note: native engine installed: engine=native reason=none version=0.144.0 target=linux-x64-gnu\n",
  );
  assert.deepEqual({ ...noted, stderr: "" }, { ...plain, stderr: "" });
});

void test("a fallback record names the engine and the reason", () => {
  const text = record({ status: "fallback", engine: "node", reason: "sandbox" });
  assert.equal(
    stderrOf(board(text, ["--plans-dir", "missing"])),
    "note: native engine fallback: engine=node reason=sandbox version=0.144.0 target=linux-x64-gnu\n",
  );
});

void test("a record that is not valid is ignored, never echoed", () => {
  for (const text of [
    "{nope",
    "[]",
    record({ schema: 2 }),
    record({ status: "fallback", engine: "node", reason: "boom\nnote: forged" }),
    record({ version: "1.0.0\nnote: forged" }),
    record({ target: "plan9" }),
    record({ updated_at: "yesterday" }),
    record({ pad: "x".repeat(5000) }),
  ])
    assert.equal(stderrOf(board(text)), "", text.slice(0, 40));
});

void test("an argument refusal and a deferral carry no note", () => {
  const refused = board(record(), ["--all"]);
  assert.equal(refused.status, "handled");
  assert.equal(stderrOf(refused), "");
  assert.equal(board(record(), ["--reconcile", "--mine", "owner-1"]).status, "defer");
  const published = board(record(), ["--publish", "out.json", "--mine", "owner-1"]);
  assert.equal(published.status, "handled");
  assert.equal(stderrOf(published), "");
  const structured = board(record(), ["--json"]);
  assert.equal(structured.status, "handled");
  assert.equal(stderrOf(structured), "");
});
