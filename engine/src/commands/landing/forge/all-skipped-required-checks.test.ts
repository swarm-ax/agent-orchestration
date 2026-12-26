import assert from "node:assert/strict";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../../core/yaml.ts";
import { nodeForgeCall } from "../node-forge.ts";
import { PendingRequiredChecks } from "./errors.ts";
import {
  BASE,
  dict,
  ENTRY,
  HEAD,
  ok,
  pull,
  queued,
  ref,
  snapshot,
  TARGET,
} from "./landing-rows.test.ts";

const GUIDANCE =
  "Wait a few seconds if the PR was just marked ready and rerun land-check, or set " +
  "preferences.landing.allow_all_skipped_required_checks: true if the diff legitimately skips every required check.";
const required = (name: string, conclusion: string) => ({ name, conclusion, isRequired: true });
const skipped = required("Lint", "SKIPPED");
const neutral = required("Build", "NEUTRAL");
const passed = required("Test", "SUCCESS");
const optional = { ...required("Optional", "SUCCESS"), isRequired: false };
const current = dict({
  repo: "github.com/o/r",
  base: BASE,
  base_ref: "main",
  head: HEAD,
  decision: "land",
});

function forge(checks: unknown[], preference?: string) {
  const assets = parseYaml(
    preference === undefined
      ? "preferences: {}"
      : "preferences:\n  landing:\n    allow_all_skipped_required_checks: " + preference,
  ) as YamlMap;
  const status = ok(snapshot({}, {}, checks));
  const runs = [ok(pull()), ok(ref()), status, ok(queued())];
  const calls: string[] = [];
  const ports = {
    cwd: "/repo",
    env: { PATH: "/bin" },
    out: () => undefined,
    assets,
    probe: () => "runs" as const,
    plain: () => true,
    exec: ({ args }: { args: readonly string[] }) => {
      calls.push(args.join(" "));
      const answer = runs.shift();
      assert.ok(answer, "unexpected gh call");
      return answer;
    },
  };
  const args = { adapter: "github", target: TARGET };
  return {
    calls,
    status: () => nodeForgeCall({ ...ports, exec: () => status }, args, "status", current),
    queue: () => nodeForgeCall(ports, args, "queue", current, { mergeQueueChecks: "in-queue" }),
  };
}

for (const [label, checks, names] of [
  ["SKIPPED", [skipped, optional], ["Lint"]],
  ["NEUTRAL", [neutral], ["Build"]],
  ["SKIPPED and NEUTRAL", [skipped, neutral], ["Build", "Lint"]],
] as const) {
  void test(`all required checks ${label} are unverified by default`, () => {
    const run = forge([...checks]);
    const state = run.status();
    assert.ok(state instanceof Map);
    assert.deepEqual(state.get("pending_checks"), names);
    assert.equal(state.get("checks_guidance"), GUIDANCE);
    assert.throws(run.queue, {
      constructor: PendingRequiredChecks,
      message: `required checks are unverified on ${HEAD} (all skipped: ${names.join(", ")}). ${GUIDANCE}`,
    });
    assert.equal(run.calls.length, 3);
  });
}

void test("a passed required check, or no required checks, preserves admission", () => {
  for (const checks of [[passed, skipped, neutral], [{ ...skipped, isRequired: false }]]) {
    const run = forge(checks);
    const state = run.status();
    assert.ok(state instanceof Map);
    assert.deepEqual(state.get("pending_checks"), []);
    assert.equal(state.has("checks_guidance"), false);
    assert.equal(run.queue(), ENTRY.enqueuedAt);
  }
});

void test("only boolean true opts out of the all-skipped hold", () => {
  const checks = [skipped, neutral];
  const allowed = forge(checks, "true");
  const state = allowed.status();
  assert.ok(state instanceof Map);
  assert.deepEqual(state.get("pending_checks"), []);
  assert.equal(allowed.queue(), ENTRY.enqueuedAt);
  for (const value of ["false", '"yes"', '"true"', "1", "null", "{}"]) {
    const run = forge(checks, value);
    assert.throws(run.queue, PendingRequiredChecks);
    assert.equal(run.calls.length, 3);
  }
});

void test("a direct landing adapter's live range also holds on all-skipped required checks", () => {
  const read = (status: string, preference: string) => {
    const assets = parseYaml(
      "preferences:\n  landing:\n    allow_all_skipped_required_checks: " + preference,
    ) as YamlMap;
    const range = {
      repo: "github.com/o/r",
      target: TARGET,
      base: BASE,
      base_ref: "main",
      head: HEAD,
      draft: false,
      checks: [{ name: "Build", status, required: true }],
    };
    const ports = {
      cwd: "/repo",
      env: { PATH: "/bin" },
      out: () => undefined,
      assets,
      probe: () => "runs" as const,
      exec: () => ok(range),
    };
    return nodeForgeCall(ports, { adapter: "/adapter", target: TARGET }, "read", null);
  };
  assert.throws(() => read("NEUTRAL", "false"), {
    constructor: PendingRequiredChecks,
    message: `required checks are unverified on ${HEAD} (all skipped: Build). ${GUIDANCE}`,
  });
  assert.ok(read("skipped", "true") instanceof Map);
  assert.ok(read("passed", "false") instanceof Map);
});
