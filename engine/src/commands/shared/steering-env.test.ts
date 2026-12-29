import assert from "node:assert/strict";
import test from "node:test";

import { hasSteeringEnv, STATE_READS } from "./steering-env.ts";

// Removed from the guard: Python reads none of them to decide an answer.
for (const name of [
  "ORCH_BIN",
  "ORCH_ANY",
  "AO_ENGINE",
  "AO_NATIVE",
  "AO_PYTHON_CLI",
  "AO_INTERNAL_STREAM",
  "AO_PLAN_LOCK_FD",
  "AO_CMD_GUARD",
  "AO_CONTEXT_SESSION",
  "AO_PRIVATE_TERMS",
  "AO_REVIEWS_LOCK_TIMEOUT_MS",
  "AO_WAIT_CHECKS_BASE_SECONDS",
  "AO_WAIT_CHECKS_BUDGET_SECONDS",
  "AO_WAIT_CHECKS_MAX_SECONDS",
  "GIT_EDITOR",
  "GIT_PAGER",
  "GIT_AUTHOR_NAME",
  "AGENT_ORCHESTRATION_ASSETS",
])
  void test(`${name} does not steer`, () => {
    assert.equal(hasSteeringEnv({ [name]: "x" }), false);
  });

for (const name of [
  "AO_FORGE_OBSERVER_CACHE",
  "AO_HOST_ID",
  "AO_IDEMPOTENCY_RETENTION_DAYS",
  "AO_LEDGER_CACHE",
  "AO_LEDGER_INDEX",
  "AO_NO_DAEMON",
  "AGENT_ORCHESTRATION_HARNESS",
  "AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT",
  "GIT_DIR",
  "GIT_CONFIG_KEY_0",
])
  void test(`${name} steers`, () => {
    assert.equal(hasSteeringEnv({ [name]: "x" }), true);
  });

void test("a command adds the variables only it reads", () => {
  const env = { AO_PRIVATE_TERMS: "x" };
  assert.equal(hasSteeringEnv(env, [...STATE_READS, "AO_PRIVATE_TERMS"]), true);
  assert.equal(hasSteeringEnv(undefined), false);
});
