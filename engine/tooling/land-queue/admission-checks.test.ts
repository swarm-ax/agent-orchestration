import assert from "node:assert/strict";
import { test } from "node:test";

import { checkAdmission } from "./admission-checks.ts";
import { admit } from "./admission.ts";
import type { CheckRunSnapshot } from "./rest-reads.ts";
import type { PullSnapshot } from "./types.ts";

const now = 3_000_000;
const headSha = "a".repeat(40);
const pull: PullSnapshot = {
  number: 1,
  title: "one",
  body: `<!-- ao-land-head: ${headSha} -->`,
  headSha,
  headRef: "one",
  baseRef: "main",
  unresolvedThreadCount: 0,
  requeueCount: 0,
  queuedAt: now - 100,
  isDraft: false,
  isFork: false,
  state: "OPEN",
  labels: ["land"],
};
const run = (conclusion: string | null, status = "completed"): CheckRunSnapshot => ({
  id: 1,
  name: "ci",
  status,
  conclusion,
  completedAt: null,
  htmlUrl: null,
});
const decide = (runs: CheckRunSnapshot[], queuedAt = pull.queuedAt) =>
  checkAdmission({ ...pull, queuedAt }, () => Promise.resolve(runs), now, ["ci"]);

void test("required checks admit success and eject each terminal non-success", async () => {
  assert.equal((await decide([run("success")])).kind, "pass");
  for (const conclusion of [
    "failure",
    "skipped",
    "neutral",
    "cancelled",
    "timed_out",
    "action_required",
  ]) {
    const decision = await decide([run(conclusion)]);
    assert.equal(decision.kind, "eject");
    assert.match(decision.reason, new RegExp(conclusion, "u"));
  }
});
void test("pending or missing checks wait until the 45 minute boundary", async () => {
  for (const runs of [[], [run(null, "in_progress")], [run(null, "queued")]]) {
    assert.equal((await decide(runs, now - 2_699_999)).kind, "wait");
    assert.equal((await decide(runs, now - 2_700_000)).kind, "eject");
    assert.equal((await decide(runs, NaN)).kind, "wait");
  }
});
void test("read errors defer even after the deadline and failed reasons are sanitized", async () => {
  assert.equal(
    (
      await checkAdmission(pull, () => Promise.reject(new Error("transient")), now + 9_000_000, [
        "ci",
      ])
    ).kind,
    "wait",
  );
  const hostile = { ...run("failure"), name: "ci\n\u001b[31msecret" };
  const result = await checkAdmission(pull, () => Promise.resolve([hostile]), now, [hostile.name]);
  assert.equal(result.reason.includes("\n") || result.reason.includes("\u001b"), false);
});
void test("waiting ancestors hold descendants and failed ancestors are ejected", () => {
  const child = { ...pull, number: 2, headRef: "two", baseRef: "one" };
  const held = admit([{ ...pull, prCheckDecision: { kind: "wait", reason: "pending" } }, child]);
  assert.deepEqual(held.admitted, []);
  assert.deepEqual(
    held.waiting.map(({ number }) => number),
    [1, 2],
  );
  const failed = admit([{ ...pull, prCheckDecision: { kind: "eject", reason: "failed" } }, child]);
  assert.deepEqual(
    failed.ejected.map(({ number }) => number),
    [1, 2],
  );
});
