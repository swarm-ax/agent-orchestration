// `land-check` under `retire: auto`: the merge stands, so the advice never throws or downloads, and
// a missing, failing or slow `swarmready` deletes nothing.
import assert from "node:assert/strict";
import * as fs from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { loadPolicy, parseYaml, spawnExec, type YamlMap } from "../../../core/entry.ts";
import { retireInstalled } from "../../worktrees/swarmready-adapter.ts";
import { answers, fakeHost, type FakeHost } from "../../worktrees/swarmready-fake.test.ts";
import type { LandArgs } from "../command.ts";
import { advicePlan, landingAdvice, type Retire } from "./worktree-advice.ts";

const AUTO = "preferences:\n  worktrees:\n    retire: auto\n";
const A: LandArgs = { adapter: "github", repo: null };
const COMMAND =
  "from another checkout of the repository run orch.py worktrees --retire --branch topic --adapter github";

function advise(host: FakeHost, assets: string, retire?: Retire, agents?: string) {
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
  const git = { exec: spawnExec, env, clock: () => 0, gitDeadline: null };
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
  const [applied, refreshed] = host.calls();
  assert.ok(applied?.includes("--mode auto --branch topic") === true, applied);
  assert.ok(refreshed?.startsWith("worktree retire ") === true, refreshed);
});

void test("land-check: an assets retire: off never calls swarmready, whatever AGENTS.md says", (t) => {
  const host = fakeHost(t, answers([]));
  const off = "preferences:\n  worktrees:\n    retire: off\n";
  const agents = '## Orchestration\n- Worktrees: {"retire":"auto"}\n';
  assert.equal(advise(host, off, undefined, agents), "");
  assert.deepEqual(host.calls(), []);
  assert.ok(fs.existsSync(host.tree));
});
