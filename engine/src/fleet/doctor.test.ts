import assert from "node:assert/strict";
import test from "node:test";

import { ownershipSnapshot, type ServiceFacts } from "./doctor.ts";

const mine = "/work/a";
const base: ServiceFacts = { service: "daemon", ownerWorktree: mine, pid: 10, alive: true };

void test("a live service owned by the caller is reusable", () => {
  assert.deepEqual(ownershipSnapshot([base], mine), [
    { service: "daemon", ownerWorktree: mine, pid: 10, reusable: true, recommendedAction: "reuse" },
  ]);
  // Trailing slashes name the same worktree; with no caller, ownership is not contested.
  assert.equal(ownershipSnapshot([base], mine + "/")[0]?.recommendedAction, "reuse");
  assert.equal(ownershipSnapshot([base])[0]?.recommendedAction, "reuse");
});

void test("a service owned by another worktree always needs the user", () => {
  for (const alive of [true, false]) {
    const [entry] = ownershipSnapshot([{ ...base, ownerWorktree: "/work/b", alive }], mine);
    assert.deepEqual([entry?.reusable, entry?.recommendedAction], [false, "ask-user"]);
  }
});

void test("a stale or dead service of the caller is stopped with its runtime", () => {
  for (const patch of [{ stale: true }, { alive: false }])
    assert.deepEqual(
      ownershipSnapshot([{ ...base, ...patch }], mine).map((e) => [
        e.reusable,
        e.recommendedAction,
      ]),
      [[false, "stop-with-runtime"]],
    );
});

void test("an unknown owner needs the user and keeps null fields", () => {
  const [entry] = ownershipSnapshot(
    [{ service: "x", ownerWorktree: null, pid: null, alive: true }],
    mine,
  );
  assert.deepEqual(entry, {
    service: "x",
    ownerWorktree: null,
    pid: null,
    reusable: false,
    recommendedAction: "ask-user",
  });
});

void test("entries sort by service and the input is not modified", () => {
  const facts = Object.freeze([
    Object.freeze({ ...base, service: "state-store" }),
    Object.freeze({ ...base, service: "daemon" }),
  ]);
  assert.deepEqual(
    ownershipSnapshot(facts, mine).map((e) => e.service),
    ["daemon", "state-store"],
  );
  assert.deepEqual(
    facts.map((f) => f.service),
    ["state-store", "daemon"],
  );
});
