// Unit tests verifying F3: withWriterLock wraps gate index persistence (including dedup updates).
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { gateLabel } from "./gate-rows.ts";
import { recordGate, type GatePorts } from "./gate-state.ts";

const REF = `demo/${gateLabel("item-1")}`;
const SEEDED =
  JSON.stringify({
    [`prod-check:${REF}`]: {
      gate: "prod-check",
      ref: REF,
      reason: "pending-land",
      inputs: "abc",
      grants: {},
      retry_after: null,
      followups: [],
    },
  }) + "\n";

function makePorts(
  ledger: string,
  events: string[],
  withWriterLock: (work: () => void) => void,
): GatePorts {
  return {
    ledger,
    plainIndex: true,
    clock: { monotonic: () => 0, sleep: () => undefined },
    locks: {
      lock: (_path, work) => work(),
      tryLock: (_path, work) => {
        events.push("index-lock:enter");
        try {
          return { value: work() };
        } finally {
          events.push("index-lock:exit");
        }
      },
    },
    files: {
      realpath: (p) => p,
      exists: () => true,
      makedirs: () => undefined,
      unlink: () => undefined,
      atomicText: () => {
        events.push("atomicText");
      },
    },
    withWriterLock,
    append: () => {
      events.push("append");
    },
    print: () => undefined,
  };
}

function runDedupHold(ports: GatePorts): void {
  recordGate(
    ports,
    {
      gate: "prod-check",
      label: "item-1",
      repo: () => "demo",
      now: () => ({ stamp: "2026-12-25T12:00:00+00:00", micros: 0 }),
      inputs: () => null,
      inputDigest: "abc",
      retryAfter: null,
      grants: new Map([["override", true]]),
    },
    { reason: "pending-land" },
    () => true,
  );
}

void test("withWriterLock wraps index persistence on deduplicated grant updates (F3)", () => {
  const root = mkdtempSync(join(tmpdir(), "strict-lock-"));
  try {
    const ledger = join(root, "ledger.jsonl");
    const index = ledger + ".gates.json";
    writeFileSync(index, SEEDED);
    const events: string[] = [];
    const ports = makePorts(ledger, events, (work) => {
      events.push("writer-lock:enter");
      try {
        work();
      } finally {
        events.push("writer-lock:exit");
      }
    });
    runDedupHold(ports);
    assert.deepEqual(events, [
      "index-lock:enter",
      "writer-lock:enter",
      "atomicText",
      "writer-lock:exit",
      "index-lock:exit",
    ]);
    assert.equal(readFileSync(index, "utf8"), SEEDED);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});

void test("withWriterLock failure aborts before atomicText on deduplicated update (F3)", () => {
  const root = mkdtempSync(join(tmpdir(), "strict-lock-fail-"));
  try {
    const ledger = join(root, "ledger.jsonl");
    writeFileSync(ledger + ".gates.json", SEEDED);
    const events: string[] = [];
    const ports = makePorts(ledger, events, () => {
      events.push("writer-lock:busy");
      throw new Error("ledger lock is unusable or busy");
    });
    assert.throws(
      () => runDedupHold(ports),
      (error: Error) => error.message.includes("ledger lock is unusable or busy"),
    );
    assert.deepEqual(events, ["index-lock:enter", "writer-lock:busy", "index-lock:exit"]);
  } finally {
    rmSync(root, { force: true, recursive: true });
  }
});
