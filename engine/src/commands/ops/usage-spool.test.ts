import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { MAPPED_USAGE_SPOOL_BYTES, MappedUsageSpool, runMappedUsage } from "./usage-spool.ts";

type Obs = { key: string; threadId?: string; outputTokens: number };

const keyFor = (requestId: string): string =>
  createHash("sha256").update(`["claude", "${requestId}"]`).digest("hex");

function readRows(ledger: string): Array<Record<string, unknown>> {
  return readFileSync(ledger, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

void test("mapped usage buffers in memory and persists new entries without touching temp disk until spool limit", () => {
  const root = mkdtempSync(join(tmpdir(), "orch-usage-spool-test-"));
  const ledger = join(root, "ledger.jsonl");
  const aliases = new Map<string, string>([["session-a", "PR-1"]]);
  const env = { AO_HOST_ID: "usage-test" };
  let tmpCalls = 0;
  const tmpDir = (): string => {
    tmpCalls += 1;
    return root;
  };
  const toBulkRow = (obs: Obs, ref: string | undefined) => ({
    key: obs.key,
    line: (host: string): string =>
      JSON.stringify({
        event: "usage",
        run_key: obs.key,
        source: "claude",
        role: ref === undefined ? "unknown" : "implementer",
        ...(ref === undefined ? {} : { ref }),
        host_id: host,
        usage: { output_tokens: { value: obs.outputTokens, provenance: "observed" } },
      }) + "\n",
  });

  try {
    assert.equal(MAPPED_USAGE_SPOOL_BYTES, 16 * 1024 * 1024);

    // 1. First run: buffered strictly in memory; temp dir is never queried.
    const first = runMappedUsage<Obs>({
      observations: [{ key: keyFor("first"), threadId: "session-a", outputTokens: 1 }],
      aliases,
      ledger,
      env,
      maxRows: 100,
      spoolOptions: { tmpDir },
      toBulkRow,
    });
    assert.equal(first.recorded, 1);
    assert.equal(first.alreadyRecorded, 0);
    assert.equal(first.matched, 1);
    assert.equal(first.spilled, false);
    assert.equal(first.summary, "usage: 1 recorded, 0 already recorded, 1 matched to plan threads");
    assert.equal(tmpCalls, 0);

    const before = readFileSync(ledger);
    utimesSync(ledger, 1, 1);
    const modified = statSync(ledger, { bigint: true }).mtimeNs;

    // 2. Second run (idempotent replay): ledger bytes and mtime stay unchanged; temp dir untouched.
    const replay = runMappedUsage<Obs>({
      observations: [{ key: keyFor("first"), threadId: "session-a", outputTokens: 1 }],
      aliases,
      ledger,
      env,
      maxRows: 100,
      spoolOptions: { tmpDir },
      toBulkRow,
    });
    assert.equal(replay.recorded, 0);
    assert.equal(replay.alreadyRecorded, 1);
    assert.equal(replay.spilled, false);
    assert.ok(readFileSync(ledger).equals(before));
    assert.equal(statSync(ledger, { bigint: true }).mtimeNs, modified);
    assert.equal(tmpCalls, 0);

    // 3. Third run: threshold forced to 1 byte spills once, preserves prior ledger bytes, appends new row.
    const spilled = runMappedUsage<Obs>({
      observations: [
        { key: keyFor("first"), threadId: "session-a", outputTokens: 1 },
        { key: keyFor("second"), threadId: "session-a", outputTokens: 1 },
      ],
      aliases,
      ledger,
      env,
      maxRows: 100,
      spoolOptions: { maxBytes: 1, tmpDir },
      toBulkRow,
    });
    assert.equal(spilled.recorded, 1);
    assert.equal(spilled.alreadyRecorded, 1);
    assert.equal(spilled.matched, 2);
    assert.equal(spilled.spilled, true);
    assert.equal(
      spilled.summary,
      "usage: 1 recorded, 1 already recorded, 2 matched to plan threads",
    );
    assert.equal(tmpCalls, 1);

    const after = readFileSync(ledger);
    assert.ok(after.subarray(0, before.length).equals(before));
    assert.deepEqual(
      readRows(ledger).map((row) => row.ref),
      ["PR-1", "PR-1"],
    );
    // Spill directory is cleaned up after close().
    assert.deepEqual(
      readdirSync(root).filter((name) => name.startsWith("orch-usage-spool-")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("mapped usage spool removes temp directory on close after spilling", () => {
  const root = mkdtempSync(join(tmpdir(), "orch-usage-spool-cleanup-"));
  const spool = new MappedUsageSpool<{ text: string }>({ maxBytes: 1, tmpDir: () => root });
  try {
    spool.write({ text: "hello" });
    assert.equal(spool.spilled, true);
    assert.equal(
      readdirSync(root).filter((name) => name.startsWith("orch-usage-spool-")).length,
      1,
    );
    spool.close();
    assert.equal(spool.spilled, false);
    assert.deepEqual(
      readdirSync(root).filter((name) => name.startsWith("orch-usage-spool-")),
      [],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
