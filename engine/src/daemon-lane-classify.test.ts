import assert from "node:assert/strict";
import test from "node:test";

import { isSlowIoRaw, resolveSlowIoDeadline } from "./daemon-lane-classify.ts";

const FAST_MS = 5_000;
const HEADROOM_MS = 5_000;
const DEFAULT_SLOW_MS = 35_000;

const rpc = (method: string, command?: string, argv: string[] = [], id: number = 1) =>
  JSON.stringify({
    jsonrpc: "2.0",
    id,
    method,
    ...(command === undefined ? {} : { params: { command, argv } }),
  });

await test("isSlowIoRaw classifies fast commands, slow-io commands, mixed batches, and invalid JSON", () => {
  for (const raw of [
    rpc("query", "severity"),
    rpc("query", "board", ["--json"]),
    rpc("mutate", "log", ["--idempotency-key=k"]),
    rpc("mutate", "review-round", ["--ref", "PR-1", "--text-only"]),
    rpc("daemon.health"),
    rpc("daemon.events"),
  ]) {
    assert.equal(isSlowIoRaw(raw), false, raw);
  }

  for (const raw of [
    rpc("query", "probe"),
    rpc("mutate", "probe", ["--idempotency-key=k"]),
    rpc("query", "land-check"),
    rpc("query", "retro-check"),
    rpc("query", "worktrees"),
    rpc("query", "prod-check"),
    rpc("query", "tick"),
    rpc("query", "correct-identity"),
    rpc("query", "scope"),
    rpc("mutate", "board"),
    rpc("query", "board", ["--reconcile"]),
    rpc("query", "board", ["--recon"]),
    rpc("mutate", "review-round", ["--base", "origin/main"]),
    rpc("mutate", "review-round", ["--hea=HEAD"]),
  ]) {
    assert.equal(isSlowIoRaw(raw), true, raw);
  }

  const mixed = JSON.stringify([
    JSON.parse(rpc("query", "severity", [], 1)),
    JSON.parse(rpc("query", "probe", [], 2)),
  ]);
  const allFast = JSON.stringify([
    JSON.parse(rpc("query", "severity", [], 1)),
    JSON.parse(rpc("mutate", "log", [], 2)),
  ]);
  assert.equal(isSlowIoRaw(mixed), true);
  assert.equal(isSlowIoRaw(allFast), false);

  for (const raw of ["not json", "", "null", "[]", "{}", "123", '"probe"']) {
    assert.equal(isSlowIoRaw(raw), false, raw);
  }
});

await test("resolveSlowIoDeadline prefers valid server timeout, falls back to env, then 30s + 5s default", () => {
  assert.equal(resolveSlowIoDeadline(12_000, "60000", FAST_MS), 12_000 + HEADROOM_MS);
  assert.equal(resolveSlowIoDeadline(1_000, undefined, FAST_MS), 1_000 + HEADROOM_MS);
  assert.equal(resolveSlowIoDeadline(300_000, undefined, FAST_MS), 300_000 + HEADROOM_MS);
  assert.equal(resolveSlowIoDeadline(undefined, "45000", FAST_MS), 45_000 + HEADROOM_MS);
  assert.equal(resolveSlowIoDeadline(999, "45000", FAST_MS), 45_000 + HEADROOM_MS);
  assert.equal(resolveSlowIoDeadline(300_001, undefined, FAST_MS), DEFAULT_SLOW_MS);
  assert.equal(resolveSlowIoDeadline(undefined, "bad", FAST_MS), DEFAULT_SLOW_MS);
  assert.equal(resolveSlowIoDeadline(undefined, "999", FAST_MS), DEFAULT_SLOW_MS);
  assert.equal(resolveSlowIoDeadline(undefined, undefined, FAST_MS), DEFAULT_SLOW_MS);
  assert.equal(resolveSlowIoDeadline(1_000, undefined, 10_000), 10_000);
});
