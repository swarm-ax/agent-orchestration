import assert from "node:assert/strict";
import { test } from "node:test";

import {
  AmbientProbeScheduler,
  evaluateCleanLand,
  evaluatePreBriefReview,
  formatDigest,
  WakeupCoalescer,
  type CleanLandInput,
  type WakeupEvent,
} from "./entry.ts";

function event(id: string, kind: WakeupEvent["kind"] = "status", atMs = 100): WakeupEvent {
  return { id, kind, atMs, source: "worker", summary: "Worker update" };
}

void test("routine events share a window starting at the first event", () => {
  const coalescer = new WakeupCoalescer();
  const first = event("first");
  const second = event("second", "completion", 20_099);
  assert.equal(coalescer.poll(100), undefined);
  assert.equal(coalescer.push(first), undefined);
  assert.equal(coalescer.push(second), undefined);
  assert.equal(coalescer.poll(20_099), undefined);
  assert.deepEqual(coalescer.poll(20_100), { events: [first, second], reason: "expired" });
  assert.equal(coalescer.poll(20_101), undefined);

  const next = event("first", "status", 21_000);
  assert.equal(coalescer.push(next), undefined);
  assert.equal(coalescer.poll(40_999), undefined);
  assert.deepEqual(coalescer.poll(41_000)?.events, [next]);
});

for (const kind of ["owner", "error", "blocker"] as const) {
  void test(`${kind} flushes immediately with buffered events`, () => {
    const coalescer = new WakeupCoalescer();
    const routine = event("routine");
    const urgent = event("urgent", kind, 101);
    coalescer.push(routine);
    assert.deepEqual(coalescer.push(urgent), { events: [routine, urgent], reason: "urgent" });
    assert.equal(coalescer.poll(30_000), undefined);
    assert.deepEqual(coalescer.push(urgent), { events: [urgent], reason: "urgent" });
  });
}

void test("only completions from the expected group count toward early closure", () => {
  const coalescer = new WakeupCoalescer();
  coalescer.expectGroup("review", ["one", "two", "two"]);
  coalescer.expectGroup("other", ["two"]);
  const noise = { ...event("noise"), expectedGroup: "review" };
  const one = { ...event("one", "completion"), expectedGroup: "review" };
  const two = { ...event("two", "completion"), expectedGroup: "review" };
  assert.equal(coalescer.push(noise), undefined);
  assert.equal(coalescer.push(one), undefined);
  const wrongGroup = { ...event("two", "status"), expectedGroup: "other" };
  assert.equal(coalescer.push(wrongGroup), undefined);
  assert.equal(coalescer.push(two), undefined);
  assert.equal(coalescer.poll(20_100)?.reason, "expired");
  assert.deepEqual(coalescer.push(two), { reason: "group-complete", events: [two] });
  assert.equal(coalescer.push(two), undefined);
  const other = { ...event("two", "completion"), expectedGroup: "other" };
  assert.equal(coalescer.poll(20_100)?.reason, "expired");
  assert.equal(coalescer.push(other)?.reason, "group-complete");
});

void test("cancelling a group disables early closure and keeps completions in the batch", () => {
  const coalescer = new WakeupCoalescer();
  coalescer.expectGroup("review", ["one"]);
  assert.equal(coalescer.cancelGroup("review"), true);
  assert.equal(coalescer.cancelGroup("review"), false);
  const completion = { ...event("one", "completion"), expectedGroup: "review" };
  assert.equal(coalescer.push(completion), undefined);
  assert.deepEqual(coalescer.poll(20_100), { reason: "expired", events: [completion] });
});

void test("the group cap evicts the oldest registration and updates existing groups in place", () => {
  const coalescer = new WakeupCoalescer({ maxGroups: 2 });
  coalescer.expectGroup("first", ["original"]);
  coalescer.expectGroup("second", ["two"]);
  coalescer.expectGroup("first", ["one"]);
  coalescer.expectGroup("third", ["three"]);

  const first = { ...event("one", "completion"), expectedGroup: "first" };
  const second = { ...event("two", "completion"), expectedGroup: "second" };
  const third = { ...event("three", "completion"), expectedGroup: "third" };
  assert.equal(coalescer.cancelGroup("first"), false);
  assert.equal(coalescer.push(first), undefined);
  assert.deepEqual(coalescer.push(second), { reason: "group-complete", events: [first, second] });
  assert.deepEqual(coalescer.push(third), { reason: "group-complete", events: [third] });
});

void test("a duplicate ID keeps the first event in the batch", () => {
  const coalescer = new WakeupCoalescer({ windowMs: 10 });
  const first = event("same");
  assert.equal(coalescer.push(first), undefined);
  assert.equal(coalescer.push(event("same", "error", 102)), undefined);
  assert.deepEqual(coalescer.poll(110), { events: [first], reason: "expired" });
});

void test("overflow delivers the buffered events and the event that triggered the flush", () => {
  const coalescer = new WakeupCoalescer({ maxPending: 2 });
  const events = [event("one"), event("two"), event("three")] as const;
  assert.equal(coalescer.push(events[0]), undefined);
  assert.equal(coalescer.push(events[1]), undefined);
  assert.deepEqual(coalescer.push(events[2]), { events, reason: "capacity" });
  assert.equal(coalescer.poll(30_000), undefined);
});

void test("coalescer rejects invalid options, events, groups, and poll timestamps", () => {
  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => new WakeupCoalescer({ windowMs: value }), {
      message: "windowMs must be a positive integer",
    });
    assert.throws(() => new WakeupCoalescer({ maxPending: value }), {
      message: "maxPending must be a positive integer",
    });
    assert.throws(() => new WakeupCoalescer({ maxGroups: value }), {
      message: "maxGroups must be a positive integer",
    });
  }
  const coalescer = new WakeupCoalescer();
  const valid = event("valid");
  for (const key of ["id", "source", "summary", "expectedGroup"] as const) {
    assert.throws(() => coalescer.push({ ...valid, [key]: " " }), TypeError);
  }
  assert.throws(() => coalescer.push({ ...valid, atMs: Number.NaN }), RangeError);
  assert.throws(() => coalescer.poll(Number.POSITIVE_INFINITY), RangeError);
  assert.throws(() => coalescer.expectGroup("", ["id"]), TypeError);
  assert.throws(() => coalescer.cancelGroup(" "), TypeError);
  assert.throws(() => coalescer.expectGroup("review", []), RangeError);
  assert.throws(() => coalescer.expectGroup("review", [" "]), TypeError);
  assert.equal(coalescer.poll(30_000), undefined);
});

void test("ambient probe reads are lazy and freshness expires at the TTL", () => {
  const probe = new AmbientProbeScheduler<string>();
  assert.deepEqual(probe.getState("account", 0), {
    status: "missing",
    shouldRefresh: true,
    reason: "missing",
  });
  probe.recordSuccess("account", "quota", 100);
  assert.deepEqual(probe.getState("account", 120_099), {
    status: "fresh",
    value: "quota",
    ageMs: 119_999,
    shouldRefresh: false,
  });
  assert.deepEqual(probe.getState("account", 120_100), {
    status: "stale",
    value: "quota",
    ageMs: 120_000,
    shouldRefresh: true,
    reason: "stale",
  });
});

void test("exhaustion invalidates freshness and retains the last value", () => {
  const probe = new AmbientProbeScheduler<number>();
  probe.recordSuccess("account", 8, 0);
  probe.recordFailure("account", new Error("unavailable"), 9);
  probe.markExhausted("account", 10);
  assert.deepEqual(probe.getState("account", 10), {
    status: "stale",
    value: 8,
    ageMs: 10,
    shouldRefresh: true,
    reason: "exhaust",
  });
  probe.recordFailure("account", new Error("unavailable"), 10);
  assert.equal(probe.getState("account", 11).shouldRefresh, false);
  assert.deepEqual(probe.keysNeedingRefresh(1010, ["account"]), ["account"]);
  probe.markExhausted("account", 12);
  assert.equal(probe.getState("account", 12).shouldRefresh, true);
  probe.recordSuccess("account", 0, 13);
  assert.equal(probe.getState("account", 13).status, "fresh");
});

void test("ambient failures back off to the cap and success resets the delay", () => {
  const probe = new AmbientProbeScheduler({ ttlMs: 1, minBackoffMs: 10, maxBackoffMs: 25 });
  for (const [atMs, delay] of [
    [0, 10],
    [10, 20],
    [30, 25],
    [55, 25],
  ] as const) {
    probe.recordFailure("account", new Error("unavailable"), atMs);
    assert.deepEqual(probe.keysNeedingRefresh(atMs, ["account"]), []);
    assert.equal(probe.getState("account", atMs + delay - 1).shouldRefresh, false);
    assert.equal(probe.getState("account", atMs + delay).shouldRefresh, true);
  }
  probe.recordSuccess("account", 1, 80);
  probe.recordFailure("account", new Error("unavailable"), 81);
  assert.equal(probe.getState("account", 90).shouldRefresh, false);
  assert.equal(probe.getState("account", 91).shouldRefresh, true);
});

void test("refresh order is exhausted, missing, then stale from oldest to newest", () => {
  const probe = new AmbientProbeScheduler({ ttlMs: 5 });
  probe.recordSuccess("newer-stale", 1, 12);
  probe.recordSuccess("older-stale", 1, 10);
  probe.recordSuccess("fresh", 1, 20);
  probe.markExhausted("exhausted", 20);
  assert.deepEqual(
    probe.keysNeedingRefresh(20, [
      "fresh",
      "newer-stale",
      "missing",
      "older-stale",
      "exhausted",
      "missing",
    ]),
    ["exhausted", "missing", "older-stale", "newer-stale"],
  );
});

void test("cache evicts the least recently updated entry even when it was read", () => {
  const probe = new AmbientProbeScheduler({ maxEntries: 2 });
  probe.recordSuccess("first", 1, 0);
  probe.recordSuccess("second", 2, 1);
  probe.recordSuccess("first", 3, 2);
  assert.equal(probe.getState("second", 3).status, "fresh");
  probe.recordSuccess("third", 4, 4);
  assert.equal(probe.getState("first", 4).value, 3);
  assert.equal(probe.getState("second", 4).status, "missing");
  assert.equal(probe.getState("third", 4).value, 4);
});

const cleanInput = {
  mode: "on",
  verdict: "clean",
  blockingFindings: 0,
  followUpFindings: 0,
  ciGreen: true,
  crossFamilyVerified: true,
  policyAuthorized: true,
  hasHold: false,
  hasPause: false,
  ambiguous: false,
  scopeChanged: false,
  mergeConflicts: false,
  ref: "#123",
  summary: "Ready to land",
} satisfies CleanLandInput;

void test("clean landing is off by default and executes the specified steps when opted in", () => {
  const { mode: _mode, ...input } = cleanInput;
  assert.deepEqual(evaluateCleanLand(input), { action: "wake", reasons: ["mode must be on"] });
  assert.deepEqual(evaluateCleanLand(cleanInput), {
    action: "execute",
    steps: ["review-round", "land-check", "complete", "item-update", "retire"],
    digest: "clean-land #123 — Ready to land",
  });
});

void test("clean landing allows non-negative integer follow-up findings", () => {
  const { summary: _summary, ...input } = cleanInput;
  const decision = evaluateCleanLand({ ...input, followUpFindings: 2 });
  assert.deepEqual(decision, {
    action: "execute",
    steps: ["review-round", "land-check", "complete", "item-update", "retire"],
    digest: "clean-land #123 — Clean review (2 follow-ups) and CI eligible",
  });
  for (const bad of [-1, Number.NaN, 1.5, "1" as never, Number.MAX_SAFE_INTEGER + 1]) {
    assert.deepEqual(evaluateCleanLand({ ...cleanInput, followUpFindings: bad }), {
      action: "wake",
      reasons: ["followUpFindings must be a non-negative integer"],
    });
  }
  const { followUpFindings: _missing, ...withoutFollowUps } = cleanInput;
  assert.deepEqual(evaluateCleanLand(withoutFollowUps), {
    action: "wake",
    reasons: ["followUpFindings must be a non-negative integer"],
  });
});

void test("clean landing allows pending CI only in in-queue mode without failures", () => {
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "in-queue",
      ciGreen: false,
      ciState: "pending",
    }),
    {
      action: "execute",
      steps: ["review-round", "land-check", "complete", "item-update", "retire"],
      digest: "clean-land #123 — Ready to land",
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "in-queue",
      ciGreen: false,
    }),
    {
      action: "wake",
      reasons: ["ci must be green or pending in merge queue"],
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "in-queue",
      ciGreen: true,
    }),
    {
      action: "wake",
      reasons: ["ci must be green or pending in merge queue"],
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "in-queue",
      ciGreen: true,
      ciState: "pending",
    }),
    {
      action: "execute",
      steps: ["review-round", "land-check", "complete", "item-update", "retire"],
      digest: "clean-land #123 — Ready to land",
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      ciGreen: false,
      ciState: "green",
    }),
    {
      action: "wake",
      reasons: ["ciState contradicts ciGreen"],
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "in-queue",
      ciState: "failing",
    }),
    {
      action: "wake",
      reasons: ["ci must not be failing"],
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "before-enqueue",
      ciGreen: false,
      ciState: "pending",
    }),
    {
      action: "wake",
      reasons: ["ciGreen must be true"],
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      ciGreen: false,
      ciState: "pending",
    }),
    {
      action: "wake",
      reasons: ["ciGreen must be true"],
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "in-queue",
      ciGreen: false,
      ciState: "green",
    }),
    {
      action: "wake",
      reasons: ["ciState contradicts ciGreen"],
    },
  );
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      ciState: "unknown" as never,
    }),
    {
      action: "wake",
      reasons: ["ciState must be green, pending, or failing"],
    },
  );
  const { summary: _summary, ciGreen: _ciGreen, ...greenByCiState } = cleanInput;
  assert.deepEqual(evaluateCleanLand({ ...greenByCiState, ciState: "green" }), {
    action: "execute",
    steps: ["review-round", "land-check", "complete", "item-update", "retire"],
    digest: "clean-land #123 — Clean review and green CI",
  });
  assert.deepEqual(
    evaluateCleanLand({
      ...cleanInput,
      mergeQueueMode: "unknown" as "before-enqueue",
    }),
    {
      action: "wake",
      reasons: ["mergeQueueMode must be before-enqueue or in-queue"],
    },
  );
});

const failingConditions = [
  ["mode", "off", "mode must be on"],
  ["verdict", "changes requested", "verdict must be clean"],
  ["blockingFindings", 1, "blockingFindings must be zero"],
  ["followUpFindings", -1, "followUpFindings must be a non-negative integer"],
  ["ciGreen", false, "ciGreen must be true"],
  ["crossFamilyVerified", false, "crossFamilyVerified must be true"],
  ["policyAuthorized", false, "policyAuthorized must be true"],
  ["hasHold", true, "hasHold must be false"],
  ["hasPause", true, "hasPause must be false"],
  ["ambiguous", true, "ambiguous must be false"],
  ["scopeChanged", true, "scopeChanged must be false"],
  ["mergeConflicts", true, "mergeConflicts must be false"],
] as const;

for (const [field, value, reason] of failingConditions) {
  void test(`clean landing wakes if ${field} fails or is absent`, () => {
    assert.deepEqual(evaluateCleanLand({ ...cleanInput, [field]: value }), {
      action: "wake",
      reasons: [reason],
    });
    const { [field]: _missing, ...input } = cleanInput;
    assert.deepEqual(evaluateCleanLand(input), { action: "wake", reasons: [reason] });
  });
}

void test("clean landing reports all failed conditions even with no input", () => {
  const decision = evaluateCleanLand();
  assert.equal(decision.action, "wake");
  assert.deepEqual(
    new Set(decision.reasons),
    new Set(failingConditions.map(([, , reason]) => reason)),
  );
});

void test("pre-brief review requires opt-in, ready handback, and clear guards", () => {
  const input = {
    mode: "on",
    handbackReady: true,
    hasHold: false,
    hasPause: false,
    ambiguous: false,
  } as const;
  assert.deepEqual(evaluatePreBriefReview(input), {
    action: "run",
    steps: ["handback", "scope", "review-pack", "select --role reviewer"],
    reasons: [],
  });
  assert.deepEqual(evaluatePreBriefReview({ ...input, handbackReady: false, hasPause: true }), {
    action: "wake",
    steps: [],
    reasons: ["hasPause must be false", "handbackReady must be true"],
  });
  assert.equal(evaluatePreBriefReview().action, "wake");
});

void test("digest replaces line breaks in every field", () => {
  assert.equal(
    formatDigest("clean\r\nland", "#12\rnext", "Ready\nfor queue"),
    "clean land #12 next — Ready for queue",
  );
});
