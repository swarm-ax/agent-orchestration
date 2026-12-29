import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { GREEN } from "./coordinator-harness.process.test.ts";
import { liveFixture } from "./live-harness.process.test.ts";

type Call = Record<"verb" | "path" | "auth" | "body", string>;

function stub(pulls: object[], calls: string) {
  return `
    import { appendFileSync } from "node:fs";
    const pulls = ${JSON.stringify(pulls)};
    globalThis.fetch = async (url, { method = "GET", headers, body }) => {
      const path = String(url).replace("https://api.github.com", "");
      const auth = headers.authorization;
      if (path !== "/graphql")
        appendFileSync(${JSON.stringify(calls)}, JSON.stringify({ verb: method, path, auth, body }) + "\\n");
      if (process.env.LEAK) return new Response(process.env.LEAK, { status: 401 });
      if (path === "/graphql") {
        const { query, variables } = JSON.parse(body);
        const one = query.includes("pullRequest(number:");
        const pull = { ...pulls.find((item) => item.number === variables.number), state: "MERGED" };
        const pageInfo = { hasNextPage: false, endCursor: "" };
        const many = { pullRequests: { nodes: pulls, pageInfo } };
        return Response.json({ data: { repository: one ? { pullRequest: pull } : many } });
      }
      if (path.includes("/check-runs?")) {
        const head = path.split("/commits/")[1].split("/")[0];
        const check_runs = ["validate", "typescript", "Native engine (ubuntu-22.04)"].map((name, index) => ({ id: index + 1, name, head_sha: head, status: "completed", conclusion: "success", completed_at: null, html_url: null }));
        return Response.json({ total_count: check_runs.length, check_runs });
      }
      return Response.json(path.includes("/runs?") ? { workflow_runs: [] } : []);
    };`;
}

function commandLine(t: TestContext) {
  const f = liveFixture(t);
  f.open(1);
  f.open(2, { labels: ["land", "hold"], file: "ghp_filename" });
  const none = { nodes: [], pageInfo: { hasNextPage: false, endCursor: "" } };
  const nodes = f.pulls.map(({ labels, ...pull }) => ({
    ...pull,
    labels: { nodes: labels.map((name) => ({ name })) },
    reviewThreads: none,
    timelineItems: { nodes: [] },
  }));
  const [calls, out, summary] = ["calls", "out", "summary"].map((name) => join(f.repo, "..", name));
  assert.ok(calls !== undefined && out !== undefined && summary !== undefined);
  writeFileSync(calls, "");
  const env = {
    ...process.env,
    GITHUB_REPOSITORY: "o/r",
    GITHUB_RUN_ID: "10",
    GITHUB_RUN_ATTEMPT: "1",
    GITHUB_OUTPUT: out,
    GITHUB_STEP_SUMMARY: summary,
    GH_TOKEN: "app-secret",
    ACTIONS_TOKEN: "job-secret",
  };
  const hooks = `data:text/javascript,${encodeURIComponent(stub(nodes, calls))}`;
  const script = join(import.meta.dirname, "coordinator.ts");
  const run = (args: string[], extra: object = {}) =>
    execFileSync(process.execPath, ["--import", hooks, script, ...args, "--mode=live"], {
      cwd: f.repo,
      encoding: "utf8",
      stdio: "pipe",
      env: { ...env, ...extra },
    });
  const read = () =>
    readFileSync(calls, "utf8")
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call);
  return { f, run, read, out };
}

void test("the live command certifies with two separate tokens and lands", (t) => {
  const { f, run, read, out } = commandLine(t);
  const planned = run(["plan", "--batch-id=", "--pr-numbers=", "--bisect-depth=0"]);
  assert.match(planned, /### Land queue live plan[^]*#2 ejected: hold-label/u);
  assert.match(readFileSync(out, "utf8"), /^has_batch=true$/mu);
  const { candidateSha, tempBranch } = f.active();
  assert.equal(tempBranch, "land/batch-10-1");
  assert.deepEqual(
    read().map(({ verb, path }) => `${verb} ${path}`),
    [
      "GET /repos/o/r/actions/workflows/engine-publish.yml/runs?branch=main&event=push&per_page=30&page=1",
      `GET /repos/o/r/commits/${f.pulls[0]?.headSha}/check-runs?per_page=100&page=1`,
      "DELETE /repos/o/r/issues/2/labels/land",
      "GET /repos/o/r/issues/2/comments?per_page=100&page=1",
      "POST /repos/o/r/issues/2/comments",
    ],
  );
  // The App token has no checks permission, so this read needs the workflow token.
  assert.equal(read().find(({ path }) => path.includes("/check-runs"))?.auth, "Bearer job-secret");
  const results = Object.entries(GREEN).map(([suite, result]) => `--${suite}=${result}`);
  const landed = run([
    "finalize",
    "--batch-id=10-1",
    `--candidate-sha=${candidateSha}`,
    ...results,
  ]);
  assert.match(landed, /LANDED [0-9a-f]{40}: #1/u);
  assert.equal(f.tip(), candidateSha);
  const statuses = read().filter(({ path }) => path === `/repos/o/r/statuses/${candidateSha}`);
  assert.deepEqual(
    statuses.map(({ auth, body }) => {
      const { state, context } = JSON.parse(body) as Record<"state" | "context", string>;
      return [state, context, auth];
    }),
    [
      ["success", "ao-land-verified", "Bearer job-secret"],
      ["success", "ao-land-certified", "Bearer app-secret"],
    ],
  );
  const writes = read().filter(({ verb, path }) => verb !== "GET" && !path.includes("/statuses/"));
  assert.ok(writes.every(({ auth }) => auth === "Bearer app-secret"));
  assert.doesNotMatch(planned + landed, /app-secret|job-secret/u);
});

void test("a live error hides both tokens and their basic form", (t) => {
  const { run } = commandLine(t);
  const basic = Buffer.from("x-access-token:app-secret").toString("base64");
  const LEAK = `AUTHORIZATION: basic ${basic} job-secret app-secret`;
  assert.throws(
    () => run(["plan"], { LEAK }),
    ({ stderr }: { stderr: string }) =>
      /AUTHORIZATION: basic \*\*\* \*\*\* \*\*\*/u.test(stderr) &&
      ![basic, "app-secret", "job-secret"].some((secret) => stderr.includes(secret)),
  );
  assert.throws(
    () => run(["plan", "--pr-numbers=1"]),
    ({ stderr }: { stderr: string }) => /live pr_numbers need/u.test(stderr),
  );
});
