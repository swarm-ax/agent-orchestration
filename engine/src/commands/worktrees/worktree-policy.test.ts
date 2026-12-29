import assert from "node:assert/strict";
import * as fs from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

import { readWorktreePolicy } from "./worktree-policy.ts";

function files() {
  const dir = fs.mkdtempSync(join(tmpdir(), "worktree-policy-"));
  const file = join(dir, "assets.yaml");
  const write = (user: string, repo?: string) => {
    fs.writeFileSync(file, `preferences:\n  worktrees: ${user}\n`);
    const line = repo === undefined ? "" : `- Worktrees: ${repo}\n`;
    fs.writeFileSync(join(dir, "AGENTS.md"), `## Orchestration\n\n${line}`);
    return readWorktreePolicy(file, dir);
  };
  return { dir, file, write };
}

const fixture = files();
after(() => fs.rmSync(fixture.dir, { recursive: true, force: true }));

function policyOf(user: string, repo?: string) {
  const found = fixture.write(user, repo);
  assert.ok(found.ok);
  return found.policy;
}

void test("defaults, then assets, then the repository line", () => {
  assert.deepEqual(policyOf(""), { retire: "advise", minIdleHours: 24, adviseOver: 20 });
  assert.deepEqual(policyOf("{retire: auto, min_idle_hours: 2}", '{"min_idle_hours":0}'), {
    retire: "auto",
    minIdleHours: 0,
    adviseOver: 20,
  });
  assert.equal(policyOf("{retire: advise}", '{"retire":"auto"}').retire, "auto");
});

void test("a user retire: off is never re-enabled by AGENTS.md", () => {
  for (const repo of ['{"retire":"auto"}', '{"retire":"advise"}']) {
    const policy = policyOf("{retire: off}", repo);
    assert.equal(policy.retire, "off");
    assert.equal(policy.offBy, "preferences.worktrees.retire");
  }
  assert.equal(policyOf("", '{"retire":"off"}').offBy, "the Worktrees.retire override");
});

void test("an invalid setting on either side is one action line", () => {
  const repos = ["auto", "[]", '{"retire":"yes"}', '{"other":1}', '{"min_idle_hours":-1}'];
  for (const repo of repos) assert.equal(fixture.write("", repo).ok, false, repo);
  for (const user of ["{retire: yes}", "{advise_over: 1.5}", "{other: 1}", "[1]"])
    assert.equal(fixture.write(user).ok, false, user);
});

void test("a missing assets file is empty, and an unreadable one fails closed", () => {
  fixture.write("", '{"retire":"auto"}');
  fs.rmSync(fixture.file);
  assert.deepEqual(readWorktreePolicy(fixture.file, fixture.dir), {
    ok: true,
    policy: { retire: "auto", minIdleHours: 24, adviseOver: 20 },
  });
  assert.equal(readWorktreePolicy(fixture.dir, fixture.dir).ok, false);
});
