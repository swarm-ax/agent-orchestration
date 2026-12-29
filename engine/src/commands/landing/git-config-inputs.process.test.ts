import assert from "node:assert/strict";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { landCheckCmd } from "./entry-p9b.ts";
import { appendRow, cleanRow, git, makeRepoFixture } from "./node-compositor-fixture.test.ts";
import { admissionReader } from "./node-facts.ts";

const POLICY = "## Orchestration\n- Repo-name: demo\n- Land: squash merge\n";
const OTHER = '[branch "other-worktree"]\n\tremote = origin\n\tmerge = refs/heads/other-worktree\n';

type Fixture = ReturnType<typeof makeRepoFixture>;
type Mutate = (f: Fixture, config: string, root: string) => void;

const append =
  (text: string): Mutate =>
  (_f, config) =>
    fs.appendFileSync(config, text);
const run =
  (...args: string[]): Mutate =>
  (f) =>
    void git(f.repo, args);

const unrelated: Record<string, Mutate> = {
  "add another branch section": append(OTHER),
  "rewrite config like git does": run("config", "branch.other-worktree.remote", "origin"),
  "edit an existing branch section": run("config", "branch.seed.merge", "refs/heads/next"),
};

const relevant: Record<string, Mutate> = {
  "origin url": run("remote", "set-url", "origin", "https://github.com/org/other.git"),
  "url rewrite": run("config", "url.https://example.org/.insteadOf", "https://github.com/"),
  "core setting": run("config", "core.ignorecase", "true"),
  include: append("[include]\n\tpath = extra\n"),
  includeIf: append('[includeIf "gitdir:/"]\n\tpath = extra\n'),
  "unsupported setting": append("[alias]\n\tx = a\\\\b\n"),
  "checkout HEAD": (_f, _c, root) => void git(root, ["symbolic-ref", "HEAD", "refs/heads/main"]),
};
// A forge target takes its base from the forge, so only local landings watch the base ref.
const localOnly: Record<string, Mutate> = {
  "base ref": (f) => void git(f.repo, ["update-ref", "refs/remotes/origin/main", f.head]),
};

// Mutates the checkout when land-check opens its reviews lock, after the inputs were read.
function landCheck(t: TestContext, mutate: Mutate, forge: boolean, linked: boolean) {
  const f = makeRepoFixture(POLICY);
  t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
  git(f.repo, ["config", "branch.seed.merge", "refs/heads/seed"]);
  let root = f.repo;
  if (linked) {
    root = join(f.dir, "linked");
    git(f.repo, ["worktree", "add", "-q", "-b", "linked", root]);
  }
  const ledger = join(f.dir, "ledger.jsonl");
  const ref = forge ? "github.com/org/demo#7" : "task-7";
  appendRow(ledger, cleanRow(ref, f.base, f.head, "rev"));
  const args = ["--ref", ref, "--risk", "low", "--repo-dir", root, "--head", f.head];
  args.push("--assets", f.assets, "--ledger", ledger);
  if (forge) {
    const state = join(f.dir, "range.json");
    const range = {
      repo: "github.com/org/demo",
      target: ref,
      base: f.base,
      base_ref: "main",
      head: f.head,
      draft: false,
      merge_queue: false,
    };
    fs.writeFileSync(state, JSON.stringify(range));
    args.push("--target", ref, "--forge-state", state);
    args.push("--write-receipt", join(f.dir, "receipt.json"));
  } else args.push("--base", f.base);
  let injected = false;
  const open = fs.openSync;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "openSync", (...params: Parameters<typeof open>) => {
    if (!injected && params[0] === ledger + ".reviews.lock.sqlite") {
      injected = true;
      mutate(f, join(f.repo, ".git/config"), root);
    }
    return open(...params);
  });
  syncBuiltinESMExports();
  const result = landCheckCmd(args, { cwd: root, env: f.env });
  assert.ok(injected, JSON.stringify(result));
  return result;
}

for (const forge of [false, true]) {
  for (const linked of [false, true]) {
    const where = `forge=${forge}, linked=${linked}`;
    for (const [name, mutate] of Object.entries(unrelated)) {
      void test(`unrelated config write keeps land-check: ${name}, ${where}`, (t) => {
        const result = landCheck(t, mutate, forge, linked);
        assert.ok(result.status === "handled" && result.exitCode === 0, JSON.stringify(result));
      });
    }
    for (const [name, mutate] of Object.entries({ ...relevant, ...(forge ? {} : localOnly) })) {
      void test(`relevant checkout change stops land-check after locking: ${name}, ${where}`, (t) => {
        assert.deepEqual(landCheck(t, mutate, forge, linked), {
          status: "handled",
          exitCode: 1,
          stdout:
            "action: landing could not finish after locking; check the ledger and rerun land-check\n",
          stderr: "",
        });
      });
    }
  }
}

// The second admission check: stamps taken before preflight, compared on every assets read.
for (const [name, mutate] of Object.entries({ ...unrelated, ...relevant })) {
  void test(`admission reader after a config or checkout change: ${name}`, (t) => {
    const f = makeRepoFixture(POLICY);
    t.after(() => fs.rmSync(f.dir, { recursive: true, force: true }));
    git(f.repo, ["config", "branch.seed.merge", "refs/heads/seed"]);
    const read = admissionReader(f.repo, () => "assets");
    assert.equal(read(), "assets");
    mutate(f, join(f.repo, ".git/config"), f.repo);
    if (name in unrelated) assert.equal(read(), "assets");
    else assert.throws(read);
  });
}
