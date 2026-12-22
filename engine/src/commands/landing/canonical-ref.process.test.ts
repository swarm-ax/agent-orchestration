// #1591 end to end on a real git checkout: land-check with `--ref <forge URL>` on a checkout without
// that remote keys the item by its ledger label (`_review_checkout_ref`), and the stale-target hold
// still prints `--ref <URL>` in its `action:` line. Python's `_check_landing_target` and the TS port
// run on the same temp repository with real git and must print the same lines.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { spawnExec } from "../../core/entry.ts";
import { reviewGit } from "../review/refs.ts";
import { checkLandingTarget, type Reminder } from "./entry.ts";
import { root } from "./policy-oracle.process.test.ts";

const URL = "https://github.com/example/project/pull/123";
const KEY = "https:-github.com-example-project-pull-123";
const temp = mkdtempSync(join(resolve(tmpdir()), "ao-canonical-ref-"));
after(() => rmSync(temp, { recursive: true, force: true }));
const env = {
  PATH: process.env.PATH ?? "",
  HOME: temp,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  AO_NO_DAEMON: "1",
  PYTHONIOENCODING: "utf-8",
};

/** A checkout whose branch head does not contain the target tip; its origin is another repository. */
function checkout(): { dir: string; head: string; tip: string } {
  const dir = join(temp, "repo");
  mkdirSync(dir);
  const git = (...args: string[]) => {
    const config = ["user.name=T", "user.email=t@example.invalid", "commit.gpgSign=false"];
    const result = spawnSync("git", [...config.flatMap((pair) => ["-c", pair]), ...args], {
      cwd: dir,
      env,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim();
  };
  const commit = (path: string) => {
    writeFileSync(join(dir, path), path);
    git("add", "-A");
    git("commit", "-q", "-m", path);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  git("remote", "add", "origin", "https://github.com/other/thing.git");
  commit("base.txt");
  git("checkout", "-q", "-b", "feature");
  const head = commit("feature.txt");
  git("checkout", "-q", "main");
  const tip = commit("target.txt");
  return { dir, head, tip };
}

const reference = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
landing_check = orch._sibling_module("orch_landing_check")
c = json.load(sys.stdin)

def shape(lines):
    return list(lines) if isinstance(lines, tuple) else lines

class Gate:
    def __init__(self):
        self.pending = []
    def hold(self, reason, action=None, *, followups=(), record=True, detail=None):
        if action is not None:
            core._action(action)
        return 3
    def defer_reminder(self, producer, prefix="advisory: "):
        self.pending.append((producer, prefix))

ref = core._review_checkout_ref(c["dir"], c["a"]["ref"])
gate, out = Gate(), io.StringIO()
a = argparse.Namespace(**c["a"])
pre = types.SimpleNamespace(gate=gate, target_tip=c["tip"], repo_dir=c["dir"], replay=a, local_remote="origin")
policy = types.SimpleNamespace(queue=False, target_policy={}, repo="example/project", ref=ref, assets={})
with contextlib.redirect_stdout(out):
    rc = landing_check._check_landing_target(core, a, pre, policy, c["head"], None, None)
    reminders = [[prefix, shape(producer(None))] for producer, prefix in gate.pending]
print(json.dumps([ref, rc, out.getvalue().splitlines(), reminders]))
`;

void test("a stale land-check prints the forge URL in --ref with real git, as Python does", () => {
  const { dir, head, tip } = checkout();
  const a = { ref: URL, risk: "low", repo: dir, base: tip, head };
  const python = spawnSync("python3", ["-c", reference], {
    cwd: root,
    env,
    encoding: "utf8",
    input: JSON.stringify({ dir, head, tip, a }),
  });
  assert.equal(python.status, 0, python.stderr);
  const [ref, rc, lines, reminders] = JSON.parse(python.stdout) as [
    string,
    number,
    string[],
    unknown,
  ];
  assert.equal(ref, KEY, "the checkout has no such remote, so Python keys the ref");

  const deferred: Reminder[] = [];
  const result = checkLandingTarget({
    a,
    replay: a,
    repoDir: dir,
    tip,
    localRemote: "origin",
    head,
    queue: false,
    targetPolicy: {},
    ref,
    assets: new Map(),
    capRecovery: null,
    capFinal: null,
    git: reviewGit(spawnExec, { cwd: dir, env }),
    clock: () => 1000,
    mergedResult: { run: () => false },
    defer: (reminder) => deferred.push(reminder),
  });
  assert.ok(result !== undefined);
  assert.equal(result.rc, rc);
  assert.deepEqual([`action: ${result.action ?? ""}`], lines);
  assert.deepEqual(
    deferred.map((reminder) => [reminder.prefix, reminder.produce()]),
    reminders,
  );
  const [action = ""] = lines;
  assert.ok(action.includes(` --ref ${URL} `), action);
  assert.ok(!action.includes("https:-"), action);
});
