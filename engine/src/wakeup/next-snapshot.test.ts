import assert from "node:assert/strict";
import { test } from "node:test";

import { AmbientProbeScheduler, WakeupCoalescer, evaluateNextSnapshot } from "./entry.ts";
import type { WakeupEvent } from "./entry.ts";

void test("snapshot reports pending and all flushed batches", () => {
  const coalescer = new WakeupCoalescer({ windowMs: 10 });
  const probeScheduler = new AmbientProbeScheduler();
  const base = { planSlug: "plan", nowMs: 1, probeKeys: [], coalescer, probeScheduler };
  const event: WakeupEvent = { id: "1", kind: "status", source: "test", summary: "done", atMs: 1 };
  const pending = evaluateNextSnapshot({ ...base, events: [event] });
  assert.equal(pending.action, "wait");
  assert.equal(pending.pendingCount, 1);
  const urgent = evaluateNextSnapshot({
    ...base,
    events: [
      { ...event, id: "2", kind: "owner" },
      { ...event, id: "3", kind: "error" },
    ],
  });
  assert.equal(urgent.action, "wake");
  assert.deepEqual(
    urgent.flushedBatches.map((batch) => batch.events.length),
    [2, 1],
  );
  evaluateNextSnapshot({ ...base, events: [event] });
  assert.equal(
    evaluateNextSnapshot({ ...base, nowMs: 11, events: [] }).flushedBatches[0]?.reason,
    "expired",
  );
});

void test("refresh priority and advisory decisions", () => {
  const probeScheduler = new AmbientProbeScheduler({ ttlMs: 10 });
  probeScheduler.recordSuccess("stale", 1, 0);
  probeScheduler.markExhausted("exhaust", 0);
  const base = {
    planSlug: "plan\nname",
    nowMs: 20,
    events: [],
    probeKeys: ["stale", "missing", "exhaust"],
    coalescer: new WakeupCoalescer(),
    probeScheduler,
  };
  const off = evaluateNextSnapshot({ ...base, cleanLandInput: {} });
  assert.deepEqual(off.refreshKeys, ["exhaust", "missing", "stale"]);
  assert.equal(off.action, "wake");
  const cleanLandInput = {
    mode: "on" as const,
    hasHold: false,
    hasPause: false,
    ambiguous: false,
    verdict: "clean",
    blockingFindings: 0,
    followUpFindings: 0,
    ciGreen: true,
    crossFamilyVerified: true,
    policyAuthorized: true,
    scopeChanged: false,
    mergeConflicts: false,
  };
  const on = evaluateNextSnapshot({ ...base, cleanLandInput });
  assert.equal(on.action, "advisory-execute");
  assert.equal(on.digest.includes("\n"), false);
  assert.equal(evaluateNextSnapshot({ ...base, cleanLandInput, preBriefInput: {} }).action, "wake");
});

void test("snapshot validates inputs", () => {
  const base = {
    planSlug: "plan",
    nowMs: 0,
    events: [],
    probeKeys: [],
    coalescer: new WakeupCoalescer(),
    probeScheduler: new AmbientProbeScheduler(),
  };
  assert.throws(() => evaluateNextSnapshot({ ...base, planSlug: " " }));
  assert.throws(() => evaluateNextSnapshot({ ...base, nowMs: Number.NaN }));
});
