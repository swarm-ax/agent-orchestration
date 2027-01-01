import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { releaseCommit } from "./commit.ts";
import { Busy, githubActions } from "./forge.ts";
import { planRelease } from "./plan.ts";
import { fakeEngine, short, world, type World } from "./world.fixture.ts";

const SCRIPT = new URL("../release.ts", import.meta.url).pathname;
const API = "repos/{owner}/{repo}/actions";
const RUNS = `${API}/workflows/release.yml/runs?event=workflow_dispatch&branch=main&per_page=20`;

type Answer = {
  status: number;
  headers?: Record<string, string>;
  body?: unknown;
  effect?: string[][];
};

// The fake gh answers `gh api --include` from answers.json, one answer per call to a path (the last
// repeats), logs each call to calls.jsonl, and runs an answer's git effects on the remote.
const FAKE_GH = `import { execFileSync } from "node:child_process";
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
const args = process.argv.slice(2);
const dir = process.env.FAKE_API;
if (args[0] !== "api" || !args.includes("--include")) process.exit(2);
const path = args.at(-1);
const body = args.includes("--input") ? readFileSync(0, "utf8") : "";
const log = join(dir, "calls.jsonl");
let seen = 0;
try {
  seen = readFileSync(log, "utf8").split("\\n").filter((line) => line !== "" && JSON.parse(line).path === path).length;
} catch {}
appendFileSync(log, JSON.stringify({ path, body }) + "\\n");
const answers = JSON.parse(readFileSync(join(dir, "answers.json"), "utf8"))[path] ?? [{ status: 404, body: { message: "Not Found" } }];
const answer = answers[Math.min(seen, answers.length - 1)];
for (const effect of answer.effect ?? []) execFileSync("git", ["-C", process.env.FAKE_REMOTE, ...effect]);
const headers = Object.entries({ "Content-Type": "application/json", ...answer.headers }).map(([k, v]) => k + ": " + v + "\\r\\n").join("");
const text = typeof answer.body === "string" ? answer.body : answer.body === undefined ? "" : JSON.stringify(answer.body);
process.stdout.write("HTTP/2.0 " + answer.status + " X\\n" + headers + "\\r\\n" + text);
process.exit(answer.status < 300 ? 0 : 1);
`;

/** A fake gh on PATH whose answers the test writes; returns the run of the CLI and the calls it made. */
function fakeGh(t: TestContext, w: World, answers: Record<string, Answer[]>) {
  const dir = mkdtempSync(join(tmpdir(), "ao-release-api-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "fake-gh.mjs"), FAKE_GH);
  const gh = `#!/bin/sh\nexec "${process.execPath}" "${dir}/bin/fake-gh.mjs" "$@"\n`;
  writeFileSync(join(dir, "bin", "gh"), gh, { mode: 0o755 });
  writeFileSync(join(dir, "answers.json"), JSON.stringify(answers));
  const env = { ...process.env, PATH: `${dir}/bin:${process.env.PATH ?? ""}`, FAKE_API: dir };
  const cli = (...args: string[]) =>
    spawnSync(process.execPath, [SCRIPT, "request", ...args], {
      cwd: w.run(w.C2).options.repo,
      env: { ...env, FAKE_REMOTE: w.repo },
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
  const calls = () =>
    readFileSync(join(dir, "calls.jsonl"), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line) => JSON.parse(line) as { path: string; body: string });
  return { cli, calls, env };
}

/** The release commit of C2 that a publish run would push, with its tag and stable as git effects. */
function released(w: World): string[][] {
  const plan = planRelease(w.repo, w.C2, w.S0);
  if (plan.kind !== "release") throw new Error(`expected a release of C2, not ${plan.kind}`);
  const out = mkdtempSync(join(tmpdir(), "ao-release-engine-"));
  const pins = fakeEngine(plan.version, w.git("rev-parse", `${w.C2}^{tree}`), out);
  const commit = releaseCommit(w.repo, plan, pins);
  rmSync(out, { recursive: true, force: true });
  return [
    ["update-ref", `refs/tags/v${plan.version}`, commit],
    ["update-ref", "refs/heads/stable", commit],
  ];
}

const completed = (conclusion: string) => ({
  status: 200,
  body: { id: 7, status: "completed", conclusion, head_sha: "c".repeat(40) },
});

void test("the command prints one final line on stdout, progress on stderr, and exits 0 or 1", (t) => {
  const w = world(t);
  const refusal = `2026-12-24T08:00:01.1234567Z failed at plan: stable went back; action: gh workflow run release.yml --ref main -f publish=true -f fixed=<sha>\n`;
  const answers: Record<string, Answer[]> = {
    [RUNS]: [{ status: 200, body: { workflow_runs: [] } }],
    [`${API}/workflows/release.yml/dispatches`]: [
      { status: 200, body: { workflow_run_id: 7 }, effect: released(w) },
    ],
    [`${API}/runs/7`]: [
      { status: 429, headers: { "Retry-After": "0" }, body: { message: "slow down" } },
      completed("success"),
    ],
  };
  const gh = fakeGh(t, w, answers);
  const ok = gh.cli("--publish");
  assert.deepEqual([ok.stdout, ok.status], [`released v1.1.0 contains ${short(w.C2)}\n`, 0]);
  assert.match(ok.stderr, /^started run 7 of release\.yml\n.*HTTP 429.*asking again in 0 s\n$/su);
  const dispatch = gh.calls().find((call) => call.path.endsWith("/dispatches"));
  const body = { ref: "main", inputs: { publish: "true" }, return_run_details: true };
  assert.deepEqual(JSON.parse(dispatch?.body ?? "{}"), body);
  const again = gh.cli("--publish");
  assert.deepEqual([again.stdout, again.status], ["included in v1.1.0\n", 0]);
  w.git("update-ref", "refs/heads/stable", w.S0);
  answers[`${API}/workflows/release.yml/dispatches`] = [
    { status: 200, body: { workflow_run_id: 7 } },
  ];
  answers[`${API}/runs/7`] = [completed("failure")];
  answers[`${API}/runs/7/jobs?filter=latest`] = [
    {
      status: 200,
      body: {
        jobs: [
          { id: 70, conclusion: "failure" },
          { id: 71, conclusion: "success" },
        ],
      },
    },
  ];
  answers[`${API}/jobs/70/logs`] = [{ status: 200, body: refusal }];
  writeFileSync(join(gh.env.FAKE_API, "answers.json"), JSON.stringify(answers));
  const refused = gh.cli("--publish");
  const action = "node engine/tooling/release.ts request --publish --fixed <sha>";
  assert.deepEqual(
    [refused.stdout, refused.status],
    [`failed at plan: stable went back; action: ${action}\n`, 1],
  );
  const usage = gh.cli("--back-to", "v1.0.0");
  assert.deepEqual([usage.stdout.split(": ")[0], usage.status], ["failed at usage", 1]);
});

void test("the forge seam tells a busy forge from a refusal", (t) => {
  const w = world(t);
  const reset = Math.floor(Date.now() / 1000) + 30;
  const gh = fakeGh(t, w, {
    [`${API}/runs/1`]: [{ status: 502, body: "Bad Gateway" }],
    [`${API}/runs/2`]: [
      {
        status: 403,
        headers: { "X-RateLimit-Remaining": "0", "X-RateLimit-Reset": String(reset) },
        body: { message: "API rate limit exceeded" },
      },
    ],
    [`${API}/runs/3`]: [
      { status: 403, body: { message: "You have exceeded a secondary rate limit" } },
    ],
    [`${API}/runs/4`]: [{ status: 404, body: { message: "Not Found" } }],
    [`${API}/workflows/release.yml/dispatches`]: [{ status: 204 }],
  });
  const saved = process.env.PATH;
  t.after(() => void (process.env.PATH = saved));
  Object.assign(process.env, { PATH: gh.env.PATH, FAKE_API: gh.env.FAKE_API });
  const actions = githubActions();
  const thrown = (id: number) => {
    try {
      actions.run(id);
    } catch (error) {
      return error;
    }
    return undefined;
  };
  const waits = [1, 2, 3].map((id) => {
    const error = thrown(id);
    return error instanceof Busy
      ? error.wait === undefined
        ? "busy"
        : Math.round(error.wait / 10_000)
      : String(error);
  });
  assert.deepEqual(waits, ["busy", 3, 6]);
  const refused = thrown(4);
  assert.ok(
    refused instanceof Error && !(refused instanceof Busy) && /HTTP 404/u.test(refused.message),
  );
  assert.equal(actions.dispatch("release.yml", { publish: "false" }), undefined);
});
