// Verifies `withState` re-resolves symlinked `--ledger` targets under the gate lock.
import assert from "node:assert/strict";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { nodeLocks } from "../landing/forge/node-locks.ts";
import { gatesLockPath, nodeStateFiles } from "../landing/forge/state-files.ts";
import { instant } from "./gate-rows.ts";
import { recordGate, type GatePorts } from "./gate-state.ts";

const NOW = "2026-12-25T12:00:00+00:00";

await test("recordGate re-resolves a symlinked ledger repointed while waiting for lock", () => {
  const base = mkdtempSync(join(tmpdir(), "gate-symlink-"));
  try {
    const [dirA, dirB, work] = [join(base, "a"), join(base, "b"), join(base, "work")];
    for (const d of [dirA, dirB, work]) mkdirSync(d);
    const [targetA, targetB, link] = [
      join(dirA, "ledger.jsonl"),
      join(dirB, "ledger.jsonl"),
      join(work, "ledger.jsonl"),
    ];
    writeFileSync(targetA, "");
    writeFileSync(targetB, "");
    symlinkSync(targetA, link);

    const files = nodeStateFiles(work);
    const realLocks = nodeLocks({ sleep: () => undefined });
    const rows: Record<string, string>[] = [];
    const notes: string[] = [];
    let tries = 0;
    let time = 0;
    const lockA = gatesLockPath(`${targetA}.gates.json`);
    const ports: GatePorts = {
      files,
      locks: {
        lock: (path, fn) => realLocks.lock(path, fn),
        tryLock<T>(path: string, fn: () => T) {
          if (path === lockA && tries === 0) {
            tries += 1;
            unlinkSync(link);
            symlinkSync(targetB, link);
            return undefined;
          }
          return realLocks.tryLock(path, fn);
        },
      },
      clock: {
        monotonic: () => time,
        sleep: (s) => {
          time += s;
        },
      },
      ledger: link,
      append: (row) => rows.push(row),
      print: (line) => notes.push(line),
    };
    const parsed = instant(NOW);
    assert.ok(parsed);
    const stamp = { stamp: NOW, micros: parsed.micros };
    recordGate(
      ports,
      {
        gate: "defer",
        label: "PR-7",
        repo: () => "demo",
        now: () => stamp,
        inputs: () => null,
        inputDigest: "0".repeat(64),
        retryAfter: null,
        grants: new Map(),
      },
      { reason: "usable-selection" },
    );
    assert.deepEqual(notes, []);
    assert.equal(rows.length, 1);
    assert.equal(existsSync(`${targetA}.gates.json`), false);
    assert.equal(existsSync(`${targetB}.gates.json`), true);
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});
