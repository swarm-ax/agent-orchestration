import assert from "node:assert/strict";
import test from "node:test";

import { CapacityLedger, type ClaimDecision } from "./capacity.ts";
import { fleetDefaults } from "./config.ts";

const config = { enabled: true, perRepo: 4, leaseMs: 1_000, waitMs: 500 };
const repo = "org/repo";

function ledger(overrides: Partial<typeof config> = {}) {
  return new CapacityLedger({ ...config, ...overrides });
}

function grant(capacity: CapacityLedger, agent: string, nowMs = 0): string {
  const decision = capacity.claim(agent, repo, nowMs);
  assert.equal(decision.reason, "granted", JSON.stringify(decision));
  assert.ok(decision.claimId !== null);
  return decision.claimId;
}

void test("grants up to the repo limit, then queues the next claimant", () => {
  const capacity = ledger();
  const ids = [1, 2, 3, 4].map(() => grant(capacity, "a"));
  assert.deepEqual(new Set(ids).size, 4);
  assert.deepEqual(capacity.claim("b", repo, 0), {
    granted: false,
    reason: "repo-full",
    claimId: null,
    limit: 4,
    held: 0,
    position: 1,
  });
  // Another repo has its own slots.
  assert.equal(capacity.claim("b", "org/other", 0).granted, true);
  assert.deepEqual(capacity.status(0), [
    { repo: "org/other", limit: 4, used: 1, waiting: 0 },
    { repo, limit: 4, used: 4, waiting: 1 },
  ]);
});

void test("measured contention halves the slots down to 1 and clean answers add one back", () => {
  const capacity = ledger();
  assert.deepEqual(
    [true, true, true, false, false, false, false].map((c) => capacity.observe(repo, c)),
    [2, 1, 1, 2, 3, 4, 4],
  );
  capacity.observe(repo, true);
  grant(capacity, "a");
  grant(capacity, "a");
  assert.equal(capacity.claim("a", repo, 0).reason, "repo-full");
  assert.equal(capacity.limit("org/untouched"), 4);
});

void test("a holder at its fair share yields a free slot to a waiter", () => {
  const capacity = ledger();
  const held = [grant(capacity, "a"), grant(capacity, "a"), grant(capacity, "a")];
  grant(capacity, "b");
  assert.equal(capacity.claim("c", repo, 0).reason, "repo-full");
  assert.ok(capacity.release(held[0] ?? ""));
  // share = floor(4 / 3 contenders) = 1; a holds 2 while c waits.
  assert.equal(capacity.claim("a", repo, 1).reason, "fair-share");
  assert.equal(capacity.claim("c", repo, 2).reason, "granted");
});

void test("counterexample: with nobody waiting the same holder takes the free slot", () => {
  const capacity = ledger();
  const held = [grant(capacity, "a"), grant(capacity, "a"), grant(capacity, "a")];
  grant(capacity, "b");
  assert.ok(capacity.release(held[0] ?? ""));
  assert.equal(capacity.claim("a", repo, 1).reason, "granted");
});

void test("waiters are served in arrival order and a newcomer cannot overtake them", () => {
  const capacity = ledger({ perRepo: 1 });
  const first = grant(capacity, "a");
  assert.equal(capacity.claim("b", repo, 1).position, 1);
  assert.equal(capacity.claim("c", repo, 2).position, 2);
  capacity.release(first);
  assert.equal(capacity.claim("c", repo, 3).reason, "queued-behind");
  assert.equal(capacity.claim("d", repo, 3).reason, "queued-behind");
  // Retrying keeps the original place.
  assert.equal(capacity.claim("c", repo, 3).position, 2);
  const second = grant(capacity, "b", 4);
  capacity.release(second);
  assert.equal(capacity.claim("d", repo, 5).reason, "queued-behind");
  grant(capacity, "c", 5);
});

void test("leases expire so a crashed holder cannot keep the slots", () => {
  const capacity = ledger({ perRepo: 1 });
  grant(capacity, "a", 0);
  assert.equal(capacity.claim("b", repo, 999).reason, "repo-full");
  assert.equal(capacity.claim("b", repo, 1_000).reason, "granted");
});

void test("a waiter that stops retrying loses its place; one that retries keeps it", () => {
  const stopped = ledger({ perRepo: 1 });
  const held = grant(stopped, "a");
  stopped.claim("b", repo, 0);
  stopped.claim("c", repo, 10);
  stopped.release(held);
  assert.equal(stopped.claim("c", repo, 500).reason, "granted");

  const retrying = ledger({ perRepo: 1 });
  const kept = grant(retrying, "a");
  retrying.claim("b", repo, 0);
  retrying.claim("c", repo, 10);
  retrying.claim("b", repo, 400);
  retrying.release(kept);
  assert.equal(retrying.claim("c", repo, 500).reason, "queued-behind");
});

void test("kill switch AO_FLEET_CAPACITY=off grants everything and records nothing", () => {
  const capacity = ledger({ enabled: false, perRepo: 1 });
  for (let i = 0; i < 5; i++)
    assert.deepEqual(capacity.claim("a", repo, i), {
      granted: true,
      reason: "unmanaged",
      claimId: null,
      limit: 1,
      held: 0,
      position: 0,
    });
  assert.deepEqual(capacity.status(0), []);
  assert.equal(capacity.release("c1"), false);
});

// Deterministic replay: the same event log yields the same decisions, no grant ever exceeds the
// slots measured at that moment, and every agent that keeps retrying is served.
function replay(seed: number) {
  let state = seed;
  const random = () => {
    state = (state * 1_103_515_245 + 12_345) % 2 ** 31;
    return state / 2 ** 31;
  };
  const capacity = new CapacityLedger(fleetDefaults.capacity);
  const agents = ["a", "b", "c", "d", "e"];
  const held = new Map<string, { id: string; until: number }[]>();
  const waitingSince = new Map<string, number>();
  const decisions: ClaimDecision[] = [];
  let longestWait = 0;
  for (let step = 0; step < 2_000; step++) {
    const now = step * 100;
    if (random() < 0.2) capacity.observe(repo, random() < 0.5);
    for (const agent of agents) {
      const mine = (held.get(agent) ?? []).filter((claim) => {
        if (claim.until > step) return true;
        capacity.release(claim.id);
        return false;
      });
      held.set(agent, mine);
      const before = capacity.status(now).find((row) => row.repo === repo);
      const decision = capacity.claim(agent, repo, now);
      // Ids carry a per-instance nonce; the replay compares their sequence.
      decisions.push({ ...decision, claimId: decision.claimId?.split(":")[1] ?? null });
      if (!decision.granted) {
        if (!waitingSince.has(agent)) waitingSince.set(agent, step);
        continue;
      }
      assert.ok((before?.used ?? 0) < decision.limit, "granted beyond the measured slots");
      longestWait = Math.max(longestWait, step - (waitingSince.get(agent) ?? step));
      waitingSince.delete(agent);
      // "a" is greedy and holds long; the rest hold for a few steps.
      const hold = agent === "a" ? 50 : 1 + Math.floor(random() * 5);
      mine.push({ id: decision.claimId ?? "", until: step + hold });
    }
  }
  const grants = agents.map(
    (agent) =>
      decisions.filter((decision, index) => decision.granted && agents[index % 5] === agent).length,
  );
  return { decisions, longestWait, grants };
}

void test("replay is deterministic, never over-grants and never starves a retrying agent", () => {
  const first = replay(7);
  assert.deepEqual(replay(7).decisions, first.decisions);
  assert.notDeepEqual(replay(8).decisions, first.decisions);
  assert.ok(first.decisions.some((decision) => decision.reason === "fair-share"));
  assert.ok(first.decisions.some((decision) => decision.reason === "queued-behind"));
  // Bounded wait: two greedy 50-step holds plus one short hold per other agent, out of 2000.
  for (const run of [first, replay(8)]) {
    assert.ok(run.longestWait <= 120, `longest wait ${run.longestWait}`);
    // The four short holders share the slots within 15% of each other.
    const short = run.grants.slice(1);
    assert.ok(Math.min(...short) * 1.15 >= Math.max(...short), JSON.stringify(run.grants));
  }
});

// R6 F1 (cases.md L1): a restarted daemon never hands out an id an old client still holds.
void test("claim ids are unique across daemon instances, so a stale release frees nothing", () => {
  const before = ledger({ perRepo: 1 });
  const stale = grant(before, "a");
  const after = ledger({ perRepo: 1 }); // the daemon restarted
  const held = grant(after, "b");
  assert.notEqual(held, stale);
  assert.equal(after.release(stale), false, "A's late release must not free B's slot");
  assert.equal(after.claim("c", repo, 1).reason, "repo-full");
  assert.equal(after.release(held), true);
});

// R6 F3 (cases.md L3): a full limits table still records a new 429, and no reduction is dropped.
void test("a 429 for a new repo is kept when the limits table is full", () => {
  const capacity = ledger();
  for (let i = 0; i < 4096; i++) capacity.observe(`org/r${i}`, true);
  assert.equal(capacity.observe("org/new", true), 2);
  assert.equal(capacity.limit("org/new"), 2, "the reduction is not dropped");
  for (const agent of ["a", "b"]) assert.equal(capacity.claim(agent, "org/new", 0).granted, true);
  assert.equal(capacity.claim("c", "org/new", 0).reason, "repo-full");
  for (const old of ["org/r0", "org/r4095"]) assert.equal(capacity.limit(old), 2, old);
});

const flood = (capacity: CapacityLedger, count: number, from = 0) => {
  for (let i = from; i < from + count; i++) capacity.observe(`org/f${i}`, true);
};

// A2 r2 F1 (cases.md L4): table pressure never gives a still-limited repo its slots back.
void test("a flood of 429s from other repos never restores a limited repo", () => {
  const capacity = ledger();
  capacity.observe(repo, true);
  assert.equal(capacity.observe(repo, true), 1);
  grant(capacity, "a");
  assert.equal(capacity.claim("b", repo, 0).reason, "repo-full");
  flood(capacity, 4096 + 10);
  assert.equal(capacity.limit(repo), 1, "no success came for this repo");
  assert.equal(capacity.claim("b", repo, 0).reason, "repo-full");
  // Cases.md L5: it recovers only through its own answers.
  assert.equal(capacity.observe(repo, false), 2);
  assert.equal(capacity.claim("b", repo, 0).granted, true);
});

// Cases.md L6: repos that recover leave the table, so a new 429 gets its own entry again.
void test("recovered repos free their entries before any overflow", () => {
  const capacity = ledger();
  flood(capacity, 4096);
  for (const step of [3, 4]) assert.equal(capacity.observe("org/f0", false), step);
  assert.equal(capacity.observe("org/next", true), 2);
  assert.equal(capacity.limit("org/healthy"), 4, "no overflow: untracked repos keep the default");
});

// Cases.md L7: repos past the table share one limit, which recovers through their own answers.
void test("overflowed repos share the lowest limit until their answers restore it", () => {
  const capacity = ledger();
  flood(capacity, 4096);
  assert.equal(capacity.observe("org/x", true), 2);
  assert.equal(capacity.observe("org/y", true), 1, "the shared overflow limit halves again");
  assert.equal(capacity.limit("org/x"), 1);
  assert.equal(capacity.limit("org/untracked"), 1, "unknown repos are held to it (fail safe)");
  for (const step of [2, 3, 4]) assert.equal(capacity.observe("org/x", false), step);
  assert.equal(capacity.limit("org/untracked"), 4, "back to the default");
  assert.equal(capacity.limit("org/f0"), 2, "table entries keep their own limit");
});

// A2 r3 R3-1 (cases.md L9): GitHub repo names are case-insensitive, so every spelling is one repo.
void test("case variants of a repo share its limit, holders and queue", () => {
  const capacity = ledger();
  capacity.observe("Org/Repo", true);
  assert.equal(capacity.observe("ORG/repo", true), 1);
  assert.equal(capacity.limit("org/REPO"), 1);
  const held = capacity.claim("a", "Org/Repo", 0).claimId;
  assert.equal(capacity.claim("b", "org/repo", 0).reason, "repo-full", "no second slot by case");
  assert.equal(capacity.claim("c", "ORG/REPO", 1).position, 2);
  assert.equal(capacity.claim("b", "oRg/RePo", 2).position, 1, "b keeps its place across case");
  assert.deepEqual(capacity.status(3), [{ repo: "org/repo", limit: 1, used: 1, waiting: 2 }]);
  assert.equal(capacity.release(held ?? ""), true);
  assert.equal(capacity.claim("c", "org/repo", 4).reason, "queued-behind", "b is still first");
  assert.equal(capacity.claim("b", "Org/repo", 4).granted, true);
});
