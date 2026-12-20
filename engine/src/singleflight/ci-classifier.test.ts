import assert from "node:assert/strict";
import { test } from "node:test";

import { classifyCiFailure } from "./ci-classifier.ts";

void test("classifies all four closed failure categories", () => {
  assert.deepEqual(classifyCiFailure({ summary: "The runner has received a shutdown signal" }), {
    category: "infra",
    retryable: true,
    max_reruns: 2,
    action: "retry",
    reason_code: "infra_runner_lost",
  });
  assert.deepEqual(classifyCiFailure({ summary: "No space left on device" }), {
    category: "infra",
    retryable: true,
    max_reruns: 2,
    action: "retry",
    reason_code: "infra_disk_full",
  });
  assert.deepEqual(classifyCiFailure({ summary: "request failed", statusCode: 503 }), {
    category: "infra",
    retryable: true,
    max_reruns: 2,
    action: "retry",
    reason_code: "infra_http_5xx",
  });
  assert.deepEqual(classifyCiFailure({ summary: "secondary rate limit exceeded" }), {
    category: "infra",
    retryable: true,
    max_reruns: 2,
    action: "retry",
    reason_code: "infra_rate_limit",
  });
  assert.deepEqual(classifyCiFailure({ summary: "read ECONNRESET during checkout" }), {
    category: "infra",
    retryable: true,
    max_reruns: 2,
    action: "retry",
    reason_code: "infra_network_transient",
  });
  assert.deepEqual(classifyCiFailure({ summary: "Failed to download action 'actions/checkout'" }), {
    category: "infra",
    retryable: true,
    max_reruns: 2,
    action: "retry",
    reason_code: "infra_action_download",
  });

  assert.deepEqual(classifyCiFailure({ summary: "bash: ruff: command not found" }), {
    category: "env",
    retryable: false,
    max_reruns: 0,
    action: "fix_environment",
    reason_code: "env_missing_tool",
  });
  assert.deepEqual(classifyCiFailure({ summary: "Unsupported Node version detected" }), {
    category: "env",
    retryable: false,
    max_reruns: 0,
    action: "fix_environment",
    reason_code: "env_version_mismatch",
  });
  assert.deepEqual(classifyCiFailure({ summary: "forbidden", statusCode: 403 }), {
    category: "env",
    retryable: false,
    max_reruns: 0,
    action: "fix_environment",
    reason_code: "env_auth_failed",
  });
  assert.deepEqual(classifyCiFailure({ summary: "exec format error on arm64 runner" }), {
    category: "env",
    retryable: false,
    max_reruns: 0,
    action: "fix_environment",
    reason_code: "env_runner_os_mismatch",
  });

  assert.deepEqual(
    classifyCiFailure({ summary: "Error: listen EADDRINUSE: address already in use" }),
    {
      category: "intermittent",
      retryable: true,
      max_reruns: 1,
      action: "retry_once",
      reason_code: "intermittent_port_in_use",
    },
  );
  assert.deepEqual(classifyCiFailure({ summary: "SQLite database is locked" }), {
    category: "intermittent",
    retryable: true,
    max_reruns: 1,
    action: "retry_once",
    reason_code: "intermittent_deadlock",
  });
  assert.deepEqual(
    classifyCiFailure({
      summary: "transient-widget-flake observed",
      flakeSignatures: ["WIDGET-FLAKE"],
    }),
    {
      category: "intermittent",
      retryable: true,
      max_reruns: 1,
      action: "retry_once",
      reason_code: "intermittent_flake_signature",
    },
  );
  assert.deepEqual(
    classifyCiFailure({
      summary: "socket hang up",
      rerunsAttempted: 1,
    }),
    {
      category: "intermittent",
      retryable: false,
      max_reruns: 1,
      action: "fix_defect",
      reason_code: "intermittent_transport_reset",
    },
  );

  assert.deepEqual(classifyCiFailure({ summary: "AssertionError: expected 1 to equal 2" }), {
    category: "defect",
    retryable: false,
    max_reruns: 0,
    action: "fix_defect",
    reason_code: "defect_assertion_failure",
  });
  assert.deepEqual(classifyCiFailure({ summary: "src/foo.ts(10,3): error TS2322" }), {
    category: "defect",
    retryable: false,
    max_reruns: 0,
    action: "fix_defect",
    reason_code: "defect_compile_or_type_error",
  });
  assert.deepEqual(classifyCiFailure({ summary: "oxlint reported 2 errors" }), {
    category: "defect",
    retryable: false,
    max_reruns: 0,
    action: "fix_defect",
    reason_code: "defect_lint_failure",
  });
  assert.deepEqual(classifyCiFailure({ summary: "unexpected failure with no known marker" }), {
    category: "defect",
    retryable: false,
    max_reruns: 0,
    action: "fix_defect",
    reason_code: "defect_unclassified",
  });
});

void test("enforces strict precedence infra > env > intermittent > defect", () => {
  const allFour = "AssertionError: fail; socket hang up; command not found; 502 Bad Gateway";
  assert.equal(classifyCiFailure({ summary: allFour }).category, "infra");

  const infraRateOverEnv403 = "API rate limit exceeded";
  assert.equal(
    classifyCiFailure({ summary: infraRateOverEnv403, statusCode: 403 }).category,
    "infra",
  );

  const envOverIntermittentAndDefect =
    "AssertionError: fail; timed out after 30s; Missing secret DEPLOY_TOKEN";
  assert.equal(classifyCiFailure({ summary: envOverIntermittentAndDefect }).category, "env");

  const intermittentOverDefect = "AssertionError: fail after EADDRINUSE on port";
  assert.equal(classifyCiFailure({ summary: intermittentOverDefect }).category, "intermittent");
});

void test("never echoes raw secrets, tokens, or file paths", () => {
  const secret = "ghp_SUPERSECRETTOKENVALUE123456";
  const path = "/home/private-user/repos/secret-repo/key.pem";
  const result = classifyCiFailure({
    summary: `Authentication failed for Bearer ${secret} reading ${path}`,
    statusCode: 401,
    flakeSignatures: [secret],
  });
  const serialized = JSON.stringify(result);
  assert.equal(result.category, "env");
  assert.ok(!serialized.includes(secret));
  assert.ok(!serialized.includes(path));
  assert.deepEqual(Object.keys(result).sort(), [
    "action",
    "category",
    "max_reruns",
    "reason_code",
    "retryable",
  ]);
});

void test("does not misclassify hosted runner provisioner headers as infra loss", () => {
  const result = classifyCiFailure({
    summary: "GitHub Hosted Runner Image Provisioner\nAssertionError: expected 1 to equal 2",
  });
  assert.equal(result.category, "defect");
  assert.equal(result.reason_code, "defect_assertion_failure");
});

void test("classifies representative 4000-line CI log under the 20 ms CI threshold (5 ms local target)", () => {
  const line =
    "2026-12-20T12:00:00.000Z [info] Running unit test suite module-check-step-ok duration=12ms result=ok\n";
  const largeSummary = line.repeat(3999) + "AssertionError: mismatch";
  assert.ok(largeSummary.length > 400_000);
  // Warm up JIT once, then measure median across multiple classifications.
  assert.equal(classifyCiFailure({ summary: largeSummary }).category, "defect");
  const samples: number[] = [];
  for (let i = 0; i < 15; i++) {
    const start = process.hrtime.bigint();
    const result = classifyCiFailure({ summary: largeSummary });
    samples.push(Number(process.hrtime.bigint() - start) / 1e6);
    assert.equal(result.category, "defect");
  }
  samples.sort((a, b) => a - b);
  const medianMs = samples[Math.floor(samples.length / 2)] ?? Infinity;
  // Target median is < 5 ms locally; allow headroom for noisy shared CI runners.
  assert.ok(
    medianMs < 20,
    `expected median classification under 20 ms, got ${medianMs.toFixed(3)} ms`,
  );
});
