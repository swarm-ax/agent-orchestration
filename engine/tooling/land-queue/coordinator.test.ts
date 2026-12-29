import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { parseCommand } from "./coordinator.ts";

const SHA = "c".repeat(40);
const NONE = { validate: "", typescript: "", "native-engine": "" };

void test("parses the workflow command lines", () => {
  const empty = ["plan", "--mode=shadow", "--batch-id=", "--pr-numbers=", "--bisect-depth=0"];
  assert.deepEqual(parseCommand(empty, 9, "2"), {
    command: "plan",
    runId: 9,
    runAttempt: 2,
    lane: 0,
    batchId: "9-2",
    prNumbers: [],
    bisectDepth: 0,
    candidateSha: "",
    expectedBaseSha: "",
    expectedProbeTree: "",
    results: NONE,
  });
  const pins = [`--expected-base-sha=${SHA}`, `--expected-probe-tree=${"d".repeat(40)}`];
  const pinned = parseCommand([...empty, ...pins], 9, "2");
  assert.deepEqual([pinned.expectedBaseSha, pinned.expectedProbeTree], [SHA, "d".repeat(40)]);
  const results = ["--validate=success", "--typescript=failure", "--native-engine=cancelled"];
  const args = ["--mode=shadow", "--batch-id=s1", "--pr-numbers=101, 102", "--bisect-depth=1"];
  const finalize = ["finalize", ...args, `--candidate-sha=${SHA}`];
  assert.deepEqual(parseCommand([...finalize, ...results], 9, "1"), {
    command: "finalize",
    runId: 9,
    runAttempt: 1,
    lane: 0,
    batchId: "s1",
    prNumbers: [101, 102],
    bisectDepth: 1,
    candidateSha: SHA,
    expectedBaseSha: "",
    expectedProbeTree: "",
    results: { validate: "success", typescript: "failure", "native-engine": "cancelled" },
  });
  assert.equal(parseCommand([...empty, "--lane=1"], 9, "2").lane, 1);
  assert.equal(parseCommand([...empty, "--bisect-depth=5"], 9, "2").bisectDepth, 5);
  assert.throws(() => parseCommand([...finalize, ...results.slice(1)], 9, "1"), /validate/u);
  assert.throws(() => parseCommand(["finalize", ...args, ...results], 9, "1"), /candidate-sha/u);
});

void test("rejects every mode but shadow and every unsafe input", () => {
  const plan = (...args: string[]) => ["plan", "--mode=shadow", ...args];
  const bad = [
    ["plan"],
    ["plan", "--mode=live"],
    ["land", "--mode=shadow"],
    ["--mode=shadow"],
    plan("extra"),
    plan("--mode", "shadow"),
    plan("--batch-id"),
    plan("--force"),
    plan("--batch-id=../main"),
    plan("--batch-id=.."),
    plan("--batch-id=a.lock"),
    plan(`--batch-id=${"a".repeat(65)}`),
    plan("--validate=success"),
    plan(`--candidate-sha=${SHA}`),
    plan("--batch-id=a\nhas_batch=true"),
    plan("--pr-numbers=1;id"),
    plan("--pr-numbers=0"),
    plan("--bisect-depth=6"),
    plan("--lane=2"),
    plan("--lane=01"),
    plan("--bisect-depth=-1"),
    plan("--expected-base-sha=main"),
    plan("--expected-probe-tree=main^{tree}"),
    plan(`--expected-probe-tree=${SHA}\n`),
  ];
  for (const argv of bad) assert.throws(() => parseCommand(argv, 9, "1"), JSON.stringify(argv));
  assert.throws(() => parseCommand(plan(), Number.NaN, "1"), /GITHUB_RUN_ID/u);
  assert.throws(() => parseCommand(plan(), 9, "0"), /GITHUB_RUN_ATTEMPT/u);
});

void test("the shadow coordinator names no operation that lands or writes to a pull request", () => {
  const source = readFileSync(new URL("coordinator.ts", import.meta.url), "utf8");
  const forbidden =
    /pushAtomicLand|retargetBeforePush|restoreRetargets|\.retarget\(|commentFailure|removeLabel|addLabel|postStatus|setBody|dispatchWorkflow|retarget\.ts/u;
  assert.doesNotMatch(source, forbidden);
  assert.doesNotMatch(source, /pushCandidate|deleteRemoteBranch|deleteBranch|clearWalCas/u);
  assert.match(
    source,
    /github: Pick<GitHub, "openPulls" \| "findDispatchedRun" \| "rerunFailedJobs">/u,
  );
  const imports = [...source.matchAll(/from "([^"]+)"/gu)].map(([, name]) => name ?? "");
  assert.ok(
    imports.every((name) => /^(?:node:|\.\/[\w-]+\.ts$)/u.test(name)),
    imports.join(),
  );
});
