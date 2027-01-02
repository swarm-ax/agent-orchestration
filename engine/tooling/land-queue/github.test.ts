import assert from "node:assert/strict";
import { test } from "node:test";

import { parseGitHubRepo, resolveToken } from "./cli.ts";
import { createGitHub, GitHubError } from "./github.ts";
import { parseReviewGateStatus } from "./review-gate.ts";

const TOKEN = "ghs_secret_token";
const json = (value: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers });

function limited(
  status: number,
  headers: Record<string, string>,
  body = {},
  retryBudgetMs?: number,
) {
  const slept: number[] = [];
  let clock = 1_000_000;
  let attempts = 0;
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    now: () => clock,
    ...(retryBudgetMs === undefined ? {} : { retryBudgetMs }),
    sleep: (ms) => {
      slept.push(ms);
      return Promise.resolve((clock += ms));
    },
    transport: () =>
      Promise.resolve(attempts++ === 0 ? json(body, status, headers) : json({}, 200)),
  });
  return { run: () => github.retarget(1, "main"), slept, attempts: () => attempts };
}

void test("waits as long as the rate limit asks, or fails at once past the budget", async () => {
  const soon = limited(429, { "retry-after": "120" });
  await soon.run();
  assert.deepEqual(soon.slept, [120_000]);
  const late = limited(429, { "retry-after": "600" });
  await assert.rejects(late.run(), /failed \(429\)/u);
  assert.deepEqual([late.slept, late.attempts()], [[], 1]);
  const dated = limited(503, { "retry-after": new Date(1_090_000).toUTCString() });
  await dated.run();
  assert.deepEqual(dated.slept, [90_000]);
  const garbled = limited(429, { "retry-after": "soon" });
  await garbled.run();
  assert.deepEqual(garbled.slept, [1000]);
  const reset = { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1060" };
  const primary = limited(403, reset);
  await primary.run();
  assert.deepEqual(primary.slept, [60_000]);
  const secondary = limited(403, {}, { message: "You have exceeded a secondary rate limit" });
  await secondary.run();
  assert.deepEqual(secondary.slept, [60_000]);
  const denied = limited(403, { "x-ratelimit-remaining": "4999", "x-ratelimit-reset": "1060" });
  await assert.rejects(
    denied.run(),
    (error: unknown) =>
      error instanceof GitHubError &&
      error.status === 403 &&
      error.rateLimited === false &&
      /failed \(403\)/u.test(error.message),
  );
  assert.deepEqual([denied.slept, denied.attempts()], [[], 1]);
  const exhausted = limited(403, { "retry-after": "600" }, { message: "quota reached" });
  await assert.rejects(
    exhausted.run(),
    (error: unknown) =>
      error instanceof GitHubError &&
      error.status === 403 &&
      error.rateLimited === true &&
      /failed \(403\)/u.test(error.message),
  );
  assert.deepEqual([exhausted.slept, exhausted.attempts()], [[], 1]);
  const abuseBody = {
    message:
      "You have triggered an abuse detection mechanism. Please wait a few minutes before you try again.",
  };
  const abuse = limited(403, {}, abuseBody);
  await abuse.run();
  assert.deepEqual(abuse.slept, [60_000]);
  const abuseExhausted = limited(403, {}, abuseBody, 10_000);
  await assert.rejects(
    abuseExhausted.run(),
    (error: unknown) =>
      error instanceof GitHubError &&
      error.status === 403 &&
      error.rateLimited === true &&
      /abuse detection/u.test(error.message),
  );
  assert.deepEqual([abuseExhausted.slept, abuseExhausted.attempts()], [[], 1]);
  const notAccessible = limited(403, {}, { message: "Resource not accessible by integration" });
  await assert.rejects(
    notAccessible.run(),
    (error: unknown) =>
      error instanceof GitHubError &&
      error.status === 403 &&
      error.rateLimited === false &&
      /Resource not accessible by integration/u.test(error.message),
  );
  assert.deepEqual([notAccessible.slept, notAccessible.attempts()], [[], 1]);
});

void test("falls back to the gh token only when the environment has none", () => {
  const none = () => assert.fail("fallback must not run");
  assert.equal(resolveToken({ GH_TOKEN: "a", GITHUB_TOKEN: "b" }, none), "a");
  assert.equal(resolveToken({ GH_TOKEN: "", GITHUB_TOKEN: "b" }, none), "b");
  assert.equal(
    resolveToken({ GH_TOKEN: "" }, () => "c\n"),
    "c",
  );
  assert.throws(() => resolveToken({}, () => ""), /set GH_TOKEN or GITHUB_TOKEN/u);
});

void test("accepts only github.com origins", () => {
  for (const url of [
    "https://github.com/o/r.git",
    "https://github.com/o/r",
    "https://x-access-token:t@github.com/o/r.git",
    "https://user@github.com/o/r.git",
    "git@github.com:o/r.git",
    "ssh://git@github.com/o/r.git",
  ])
    assert.equal(parseGitHubRepo(url), "o/r", url);
  for (const url of [
    "https://mirror-github.com/o/r.git",
    "git@evilgithub.com:o/r.git",
    "https://github.com.evil.test/o/r.git",
    "https://evil.test/@github.com/o/r.git",
    "/srv/github.com/o/r.git",
    "origin",
    "",
    "https://mirror.example?tag@github.com/org/repo.git",
    "https://mirror.example#tag@github.com/org/repo.git",
    "https://github.com/o/r.git?x=1",
    "https://github.com/o/r.git#frag",
    "https://github.com/o/r?",
    "https://github.com/o/r#",
    "https://github.com/o/r/extra",
  ])
    assert.equal(parseGitHubRepo(url), "", url);
});

void test("status history preserves newest first and rejects invalid review evidence", async () => {
  const head = "a".repeat(40);
  const valid = {
    context: "ao/review-gate",
    state: "success",
    description: "v1 pr=#5 mode=review risk=m rounds=2 xfam=0 base=bbbbbbbbbbbb",
  };
  const failed = { ...valid, state: "failure" };
  const github = createGitHub({
    repo: "o/r",
    token: TOKEN,
    transport: (url) => {
      assert.equal(new URL(url).pathname, `/repos/o/r/commits/${head}/statuses`);
      return Promise.resolve(
        Response.json(
          new URL(url).searchParams.get("page") === "1" ? Array(100).fill(failed) : [valid],
        ),
      );
    },
  });
  const rows = await github.statusesRest(head);
  assert.equal(rows.length, 101);
  assert.equal(parseReviewGateStatus(rows[0]), null);
  assert.deepEqual(parseReviewGateStatus(rows[100]), {
    pr: 5,
    mode: "review",
    risk: "m",
    rounds: 2,
    xfam: 0,
    base: "bbbbbbbbbbbb",
  });
  for (const over of [
    { context: "other" },
    { description: valid.description + " private" },
    { description: valid.description.replace("review", "release") },
    { description: null },
  ])
    assert.equal(parseReviewGateStatus({ ...valid, ...over }), null);
  await assert.rejects(github.statusesRest("short"), /malformed/u);
});
