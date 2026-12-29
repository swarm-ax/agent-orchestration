import assert from "node:assert/strict";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { after, test, type TestContext } from "node:test";

import { gateSandboxes, type GateState } from "../../../tooling/concurrency/gate-sandbox.ts";
import { spawnTextExec } from "../../core/git-text.ts";
import { deferralReason } from "../shared/result.ts";
import { createReadJournal, watchPlainGit } from "./entry-e1.ts";

const { setup, cleanup } = gateSandboxes();
after(cleanup);

const BRANCH = '[branch "sibling"]\n\tremote = origin\n';

function watch(state: GateState, exec = spawnTextExec) {
  const journal = createReadJournal();
  const options = { mode: "refs", requireFullHistory: true, semanticConfig: true, exec } as const;
  watchPlainGit(journal, state.work, state.env, options);
  return journal;
}

function sandbox(t: TestContext) {
  const { state, cleanup: remove } = setup()();
  t.after(remove);
  const config = join(state.work, ".git", "config");
  return { state, config, worktree: join(state.work, ".git", "config.worktree") };
}

function defers(run: () => unknown, label: string): void {
  assert.throws(run, (error: unknown) => deferralReason(error) !== undefined, label);
}

function duringConfig(edit: () => void): typeof spawnTextExec {
  return (request) => {
    const result = spawnTextExec(request);
    if (request.args[0] === "config") edit();
    return result;
  };
}

void test("the semantic gate accepts both local configs as origins and ignores sibling branches", (t) => {
  const { state, config, worktree } = sandbox(t);
  appendFileSync(config, "[extensions]\n\tworktreeConfig = true\n");
  writeFileSync(worktree, "[advice]\n\tdetachedHead = false\n");
  const journal = watch(
    state,
    duringConfig(() => appendFileSync(config, BRANCH)),
  );
  assert.equal(journal.verify(), true);
  appendFileSync(worktree, "[advice]\n\tskippedCherryPicks = false\n");
  assert.equal(journal.verify(), false);
});

void test("the semantic gate still rejects unsafe settings and origins outside the seal", (t) => {
  const { state, config } = sandbox(t);
  const original = readFileSync(config, "utf8");
  for (const unsafe of [
    "[include]\n\tpath = extra.cfg\n",
    '[includeIf "gitdir:/nope/"]\n\tpath = extra.cfg\n',
    "[core]\n\tworktree = /elsewhere\n",
    "[core]\n\tbare = true\n",
    "[extensions]\n\trefStorage = reftable\n",
  ]) {
    writeFileSync(config, original + unsafe);
    defers(() => watch(state), unsafe);
  }
  writeFileSync(config, original);
  const stranger = join(state.home, "stranger.cfg");
  writeFileSync(stranger, "");
  for (const origin of [`file:${stranger}`, "command:"]) {
    const stdout = new TextEncoder().encode(`${origin}\0remote.origin.url\nfixture\0`);
    const answer = { kind: "exit", status: 0, stdout, stderr: new Uint8Array() } as const;
    const exec: typeof spawnTextExec = (request) =>
      request.args[0] === "config" ? answer : spawnTextExec(request);
    defers(() => watch(state, exec), origin);
  }
});

void test("the semantic gate rejects a remote that changes while Git answers", (t) => {
  const { state, config } = sandbox(t);
  const remote = '[remote "origin"]\n\tpushurl = https://github.com/acme/elsewhere.git\n';
  const exec = duringConfig(() => appendFileSync(config, remote));
  defers(() => watch(state, exec), "remote change");
});
