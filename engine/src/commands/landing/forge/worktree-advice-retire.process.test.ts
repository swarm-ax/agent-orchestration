// `land-check` under `retire: auto`: the merge stands, so the advice never throws or downloads, and
// a missing, failing or slow `swarmready` deletes nothing.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { loadPolicy, parseYaml, spawnExec, type YamlMap } from "../../../core/entry.ts";
import { spawnTextExec } from "../../../core/git-text.ts";
import { retireInstalled } from "../../worktrees/swarmready-adapter.ts";
import { answers, fakeHost, type FakeHost } from "../../worktrees/swarmready-fake.test.ts";
import type { LandArgs } from "../command.ts";
import { advicePlan, landingAdvice, type Retire } from "./worktree-advice.ts";

const AUTO = "preferences:\n  worktrees:\n    retire: auto\n";
const A: LandArgs = { adapter: "github", repo: null };
const COMMAND =
  "from another checkout of the repository run orch worktrees --retire --branch topic --adapter github";

function advise(
  host: FakeHost,
  assets: string,
  retire?: Retire,
  agents?: string,
  platform: NodeJS.Platform = "linux",
) {
  fs.writeFileSync(host.assets, assets);
  if (agents !== undefined) fs.writeFileSync(join(host.repo, "AGENTS.md"), agents);
  const plan = advicePlan(
    {
      assets: () => parseYaml(assets) as YamlMap,
      assetsFile: () => host.assets,
      repoDir: () => host.repo,
      policy: () =>
        loadPolicy("repo", (file) =>
          fs.existsSync(join(host.repo, file)) ? fs.readFileSync(join(host.repo, file)) : undefined,
        ),
    },
    A,
  );
  // A caller's environment may allow downloads; the advice still forbids them.
  const env = { ...host.env, AO_SWARMREADY_AUTO_INSTALL: "1" };
  // The command forms are Linux's whichever host runs the test.
  const git = { exec: spawnExec, env, clock: () => 0, gitDeadline: null, platform };
  return landingAdvice(git, plan, A, host.head, retire);
}

void test("land-check with retire: auto and no swarmready downloads and deletes nothing", (t) => {
  const host = fakeHost(t);
  const fetched = t.mock.method(globalThis, "fetch", () => assert.fail("land-check downloaded"));
  const said = advise(host, AUTO);
  assert.ok(said.startsWith("; note: swarmready is unavailable ("), said);
  assert.ok(said.includes("); every worktree is kept; "), said);
  assert.ok(said.endsWith(COMMAND), said);
  assert.equal(fetched.mock.callCount(), 0);
  assert.ok(fs.existsSync(host.tree));
});

void test("land-check asks swarmready with downloads disabled", (t) => {
  const host = fakeHost(t);
  const seen: (string | undefined)[] = [];
  advise(host, AUTO, (request) => {
    seen.push(request.env?.AO_SWARMREADY_AUTO_INSTALL, request.mode, request.branch);
    return retireInstalled(request);
  });
  assert.deepEqual(seen, ["0", "auto", "topic"]);
});

void test("land-check with a failing swarmready keeps every worktree and says so", (t) => {
  const failed = JSON.stringify({ data: [], error: { message: "boom.", nextAction: "look" } });
  for (const [script, cause] of [
    ["exit 2", "exited 2 without JSON"],
    [`printf '%s' '${failed}'; exit 1`, "boom. Next: look"],
  ] as const) {
    const host = fakeHost(t, script);
    const said = advise(host, AUTO);
    assert.ok(said.startsWith("; note: ") && said.includes(cause), said);
    assert.ok(said.endsWith(COMMAND), said);
    assert.ok(fs.existsSync(host.tree));
  }
});

void test("land-check with a swarmready timeout keeps every worktree and does not throw", (t) => {
  const host = fakeHost(t, answers([]));
  const said = advise(host, AUTO, (request) =>
    retireInstalled({ ...request, exec: () => ({ kind: "timeout" }) }),
  );
  assert.ok(said.includes("swarmready retire timed out") && said.endsWith(COMMAND), said);
  assert.ok(fs.existsSync(host.tree));
});

void test("land-check retires the merged branch through swarmready and counts it", (t) => {
  const row = { path: "/w/a", branch: "topic", verdict: "retired", reason: "retired" };
  const host = fakeHost(t, answers([row]));
  assert.equal(advise(host, AUTO), `; retired 1 worktree(s); ${COMMAND} to retry kept worktrees`);
  const calls = host.calls();
  assert.equal(calls.length, 1);
  assert.ok(calls[0]?.includes("--mode auto --branch topic") === true, calls[0]);
});

void test("land-check: an assets retire: off never calls swarmready, whatever AGENTS.md says", (t) => {
  const host = fakeHost(t, answers([]));
  const off = "preferences:\n  worktrees:\n    retire: off\n";
  const agents = '## Orchestration\n- Worktrees: {"retire":"auto"}\n';
  assert.equal(advise(host, off, undefined, agents), "");
  assert.deepEqual(host.calls(), []);
  assert.ok(fs.existsSync(host.tree));
});

const gone = (host: FakeHost) => `git -C '${host.repo}' worktree remove --force '${host.tree}'`;

void test("a failure after a retirement effect is indeterminate, never a kept worktree", (t) => {
  for (const [end, retire] of [
    ["exit 2", undefined],
    [
      "exit 0",
      (request: Parameters<Retire>[0]) =>
        retireInstalled({
          ...request,
          // The call ran, removed the checkout and then did not answer in time.
          exec: (run) => (spawnTextExec(run), { kind: "timeout" }),
        }),
    ],
  ] as const) {
    const host = fakeHost(t, "exit 0");
    fs.writeFileSync(
      join(host.top, "package/bin/swarmready"),
      `#!/bin/sh\n${gone(host)}\n${end}\n`,
    );
    const said = advise(host, AUTO, retire);
    assert.ok(!fs.existsSync(host.tree), "the checkout was removed before the failure");
    assert.ok(said.startsWith("; note: retirement outcome is indeterminate ("), said);
    assert.ok(!said.includes("kept;") && !said.includes("0 worktree"), said);
  }
});

void test("an error that carries rows keeps the confirmed retired count", (t) => {
  const row = { path: "/w/a", branch: "topic", verdict: "retired", reason: "retired" };
  const body = JSON.stringify({ data: [row], error: { message: "boom.", nextAction: "look" } });
  for (const status of [1, 2]) {
    const host = fakeHost(t, `printf '%s' '${body}'; exit ${status}`);
    const said = advise(host, AUTO);
    assert.ok(said.startsWith("; retired 1 worktree(s); note: "), said);
    assert.ok(said.includes("boom. Next: look"), said);
    assert.equal(said.includes("indeterminate"), status === 2, said);
  }
});

void test("the calls after a merge use the budget without a post-delete refresh", (t) => {
  const row = { path: "/w/a", branch: "topic", verdict: "retired", reason: "retired" };
  const stdout = Buffer.from(JSON.stringify({ data: [row], error: null }));
  const host = fakeHost(t, answers([]));
  const seen: number[] = [];
  const said = advise(host, AUTO, (request) =>
    retireInstalled({
      ...request,
      clock: () => 1_000,
      exec: (run) => {
        seen.push(run.timeoutMs ?? 0);
        return { kind: "exit", status: 0, stdout, stderr: Buffer.alloc(0) };
      },
    }),
  );
  assert.deepEqual(seen, [30_000]);
  assert.ok(said.startsWith("; retired 1 worktree(s); "), said);
});

void test("bulk retire preview and apply share one time budget", (t) => {
  const eligible = { path: "/w/a", branch: "topic", verdict: "retire", reason: "eligible" };
  const retired = { path: "/w/a", branch: "topic", verdict: "retired", reason: "retired" };
  for (const [spent, limits] of [
    [25_000, [30_000, 5_000]],
    [31_000, [30_000]],
  ] as const) {
    const host = fakeHost(t, answers([]));
    fs.writeFileSync(host.assets, AUTO);
    let now = 1_000;
    const seen: number[] = [];
    const report = retireInstalled({
      repoDir: host.repo,
      assetsFile: host.assets,
      operation: "retire",
      mode: "manual",
      budgetMs: 30_000,
      env: host.env,
      platform: "linux",
      clock: () => now,
      exec: (run) => {
        seen.push(run.timeoutMs ?? 0);
        now += spent;
        const data = run.args.includes("--apply") ? [retired] : [eligible];
        const stdout = Buffer.from(JSON.stringify({ data, error: null }));
        return { kind: "exit", status: 0, stdout, stderr: Buffer.alloc(0) };
      },
    });
    assert.deepEqual(seen, limits);
    assert.equal(report.retired, spent < 30_000 ? 1 : 0);
  }
});

void test("on macOS the merge advice names the checkout by path", (t) => {
  const host = fakeHost(t, answers([]));
  const said = advise(host, AUTO, undefined, undefined, "darwin");
  assert.ok(
    said.includes(`run orch worktrees --retire --path ${host.tree} --adapter github`),
    said,
  );
});
