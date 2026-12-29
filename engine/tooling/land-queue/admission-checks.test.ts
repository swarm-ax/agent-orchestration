import assert from "node:assert/strict";
import { test } from "node:test";

import { checkAdmission } from "./admission-checks.ts";
import { admit } from "./admission.ts";
import { GitHubError } from "./github.ts";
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
const MIN = 60_000;
const iso = (ms: number) => new Date(ms).toISOString();
const run = (
  conclusion: string | null,
  status = "completed",
  over: Partial<CheckRunSnapshot> = {},
): CheckRunSnapshot => ({
  id: 1,
  name: "ci",
  status,
  conclusion,
  startedAt: null,
  completedAt: null,
  htmlUrl: null,
  ...over,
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
    const decision = await decide([
      run(conclusion, "completed", { htmlUrl: "https://github.com/o/r/actions/runs/42" }),
    ]);
    assert.equal(decision.kind, "eject");
    assert.match(decision.reason, new RegExp(conclusion, "u"));
    assert.match(decision.reason, /enqueue 1 --head/u);
    if (conclusion === "failure") assert.match(decision.reason, /gh run rerun 42 --failed/u);
  }
});
void test("pending or missing checks wait until the 45 minute boundary", async () => {
  for (const runs of [[], [run(null, "in_progress")], [run(null, "queued")]]) {
    assert.equal((await decide(runs, now - 2_699_999)).kind, "wait");
    const expired = await decide(runs, now - 2_700_000);
    assert.equal(expired.kind, "eject");
    assert.doesNotMatch(expired.reason, /queue will wait/u);
    assert.match(expired.reason, /enqueue 1 --head/u);
    assert.equal((await decide(runs, NaN)).kind, "wait");
  }
});
void test("grace anchor advances to relaunched check startedAt or head completedAt", async () => {
  const oldQueuedAt = now - 50 * MIN;
  const relaunched = [run(null, "in_progress", { startedAt: iso(now - 2 * MIN) })];
  assert.equal((await decide(relaunched, oldQueuedAt)).kind, "wait");
  const staleStarted = [run(null, "in_progress", { startedAt: iso(now - 46 * MIN) })];
  assert.equal((await decide(staleStarted, oldQueuedAt)).kind, "eject");

  const otherDone = run("success", "completed", {
    id: 2,
    name: "other",
    completedAt: iso(now - 2 * MIN),
  });
  const queuedAfterDone = [run(null, "queued"), otherDone];
  assert.equal((await decide(queuedAfterDone, oldQueuedAt)).kind, "wait");
  assert.equal((await decide([otherDone], oldQueuedAt)).kind, "wait");

  const oldDone = { ...otherDone, completedAt: iso(now - 46 * MIN) };
  assert.equal((await decide([run(null, "queued"), oldDone], oldQueuedAt)).kind, "eject");
  assert.equal((await decide([oldDone], oldQueuedAt)).kind, "eject");
  assert.equal((await decide(relaunched, NaN)).kind, "wait");
});
void test("read errors defer even after the deadline and failed reasons are sanitized", async () => {
  const transient = await checkAdmission(
    pull,
    () => Promise.reject(new Error("transient\n\u001b[31mghs_secret_token")),
    now + 9_000_000,
    ["ci"],
  );
  assert.equal(transient.kind, "wait");
  assert.match(transient.reason, /checks unavailable \(transient/u);
  assert.equal(
    transient.reason.includes("\n") ||
      transient.reason.includes("\u001b") ||
      transient.reason.includes("ghs_secret_token"),
    false,
  );
  const hostile = { ...run("failure"), name: "ci\n\u001b[31msecret" };
  const result = await checkAdmission(pull, () => Promise.resolve([hostile]), now, [hostile.name]);
  assert.equal(result.reason.includes("\n") || result.reason.includes("\u001b"), false);
});
void test("permanent auth errors throw GitHubError with HTTP status and permission hint", async () => {
  for (const status of [401, 403]) {
    const err = new GitHubError(
      status,
      `GitHub GET /repos/o/r/commits/${headSha}/check-runs failed (${status}):\n\u001b[31mResource not accessible ghs_secret_token`,
    );
    await assert.rejects(
      checkAdmission(pull, () => Promise.reject(err), now, ["ci"]),
      (caught: unknown) => {
        assert.ok(caught instanceof GitHubError);
        assert.equal(caught.status, status);
        assert.match(caught.message, new RegExp(`HTTP ${status}:`, "u"));
        assert.match(caught.message, /checks: read/u);
        assert.equal(
          caught.message.includes("\n") ||
            caught.message.includes("\u001b") ||
            caught.message.includes("ghs_secret_token"),
          false,
        );
        return true;
      },
    );
  }
});
void test("permanent 4xx errors eject immediately even with NaN queuedAt and omit raw body", async () => {
  for (const status of [400, 404, 422]) {
    const detail = `No commit found [evil](https://evil.test) <img src=x onerror=alert(1)> ${"x".repeat(400)}`;
    const decision = await checkAdmission(
      { ...pull, queuedAt: NaN },
      () => Promise.reject(new GitHubError(status, detail)),
      now,
      ["ci"],
    );
    assert.equal(decision.kind, "eject");
    assert.match(decision.reason, new RegExp(`\\(HTTP ${status}\\)`, "u"));
    assert.match(decision.reason, /enqueue 1 --head/u);
    assert.doesNotMatch(decision.reason, /evil\.test|<img|No commit found/u);
  }
});
void test("transient HTTP and network errors wait even past the deadline and surface cause", async () => {
  for (const status of [408, 429, 500, 503]) {
    const decision = await checkAdmission(
      pull,
      () => Promise.reject(new GitHubError(status, `failed (${status})`)),
      now + 9_000_000,
      ["ci"],
    );
    assert.equal(decision.kind, "wait");
    assert.match(decision.reason, new RegExp(`HTTP ${status}:`, "u"));
    assert.match(decision.reason, /checks unavailable/u);
  }
  const byFlag = await checkAdmission(
    pull,
    () => Promise.reject(new GitHubError(403, "quota exhausted", { rateLimited: true })),
    now + 9_000_000,
    ["ci"],
  );
  assert.equal(byFlag.kind, "wait");
  assert.match(byFlag.reason, /HTTP 403:/u);
  const byMessage = await checkAdmission(
    pull,
    () => Promise.reject(new GitHubError(403, `API rate limit exceeded ${"x".repeat(400)}`)),
    now + 9_000_000,
    ["ci"],
  );
  assert.equal(byMessage.kind, "wait");
  assert.match(byMessage.reason, /HTTP 403:/u);
  const abuse = await checkAdmission(
    pull,
    () =>
      Promise.reject(
        new GitHubError(
          403,
          "You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.",
        ),
      ),
    now + 9_000_000,
    ["ci"],
  );
  assert.equal(abuse.kind, "wait");
  assert.match(abuse.reason, /HTTP 403:.*abuse detection/u);
  const network = await checkAdmission(
    pull,
    () => Promise.reject(new GitHubError(0, "socket hang up")),
    now + 9_000_000,
    ["ci"],
  );
  assert.equal(network.kind, "wait");
  assert.match(network.reason, /network error: socket hang up/u);
  assert.doesNotMatch(network.reason, /HTTP 0/u);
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
