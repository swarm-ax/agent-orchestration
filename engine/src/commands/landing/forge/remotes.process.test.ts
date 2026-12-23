// The forge remotes of real checkouts and the advertised head of real `git ls-remote` runs against the
// Python oracle (B6f0, design R7-R9): seeded remotes through `_remote_names` and
// `_checkout_forge_remotes`, and `_advertised` on a bare repository and on fake gits on PATH.
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { spawnExec } from "../../../core/entry.ts";
import { reviewGit } from "../../review/refs.ts";
import { faithfulGit, remoteNames } from "../target-facts.ts";
import { advertisedHead, checkoutForgeRemotes } from "./entry.ts";
import {
  advertised,
  DEFERRED,
  ENV,
  generator,
  git,
  ported,
  python,
  remoteUrl,
  top,
} from "./remotes-harness.process.test.ts";
import type { Gen } from "./remotes-harness.process.test.ts";

const NAMES = ["origin", "upstream", "fork", "a\vb", "x.y", "with space", "Up", "u\u2028v"];
const REPOS = ["github.com/owner/repo", "github.com/Owner/Repo", "gitlab.example.org/owner/repo"];
const CANDIDATES = [
  ...REPOS,
  "h/owner/repo",
  "github.com/o/r",
  "Git.example.org/x",
  "h:8080/a/b/c",
];

/** A checkout with seeded remotes: URL lists, pushurl-only and URL-less remotes, and insteadOf rules. */
function checkout(gen: Gen, index: number): string {
  const root = join(top, `checkout-${index}`);
  git(top, ["init", "-q", root]);
  const count = 1 + Math.floor(gen.next() * 5);
  for (const name of new Set(Array.from({ length: count }, () => gen.pick(NAMES)))) {
    const kind = gen.next();
    if (kind < 0.08)
      git(root, ["config", `remote.${name}.fetch`, `+refs/heads/*:refs/x/${index}/*`]);
    else if (kind < 0.14) git(root, ["config", `remote.${name}.pushurl`, remoteUrl(gen)]);
    else {
      const first = gen.maybe(0.5, () => `https://${gen.pick(REPOS)}.git`) ?? remoteUrl(gen);
      git(root, ["config", "--add", `remote.${name}.url`, first]);
      gen.maybe(0.15, () => git(root, ["config", "--add", `remote.${name}.url`, remoteUrl(gen)]));
    }
  }
  const rewrite = gen.pick(["gh:", "https://github.com/"]);
  gen.maybe(0.3, () => git(root, ["config", "url.https://github.com/.insteadOf", rewrite]));
  return root;
}

void test("real checkouts' remotes for a repository are those `_checkout_forge_remotes` yields (R7, R8)", () => {
  const gen = generator(617_61);
  const roots = Array.from({ length: 60 }, (_, index) => checkout(gen, index));
  const expected = python(roots.map((root) => ["remotes", root, CANDIDATES]));
  let matched = 0;
  let deferred = 0;
  for (const [index, root] of roots.entries()) {
    // The fact reader's Git: `_git(root, ...)` with the port's checks.
    const reader = faithfulGit(reviewGit(spawnExec, { cwd: root, env: ENV }), root);
    const actual = ported(() => {
      const names = remoteNames(reader);
      return [names, CANDIDATES.map((repo) => checkoutForgeRemotes(reader, repo, names))];
    });
    if (actual === DEFERRED) {
      deferred++;
      continue;
    }
    assert.deepEqual(actual, expected[index], root);
    matched += (actual[1] as string[][]).filter((names) => names.length > 0).length;
  }
  assert.ok(deferred < 3, `${deferred} of 60 checkouts deferred`);
  assert.ok(matched > 20, `only ${matched} repositories matched a remote`);
});

/** A directory holding a fake `git` that runs `body`. */
function fakeGit(name: string, body: string): string {
  const dir = join(top, `bin-${name}`);
  mkdirSync(dir);
  writeFileSync(join(dir, "git"), `#!/bin/sh\n${body}\n`);
  chmodSync(join(dir, "git"), 0o755);
  return dir;
}

void test("the advertised head of real remotes and fake gits is what `_advertised` reads (R9)", () => {
  const bare = join(top, "bare.git");
  const work = join(top, "work");
  git(top, ["init", "-q", "--bare", "-b", "trunk", bare]);
  git(top, ["init", "-q", "-b", "trunk", work]);
  const identity = ["-c", "user.name=o", "-c", "user.email=o@example.com"];
  git(work, [...identity, "commit", "-q", "--allow-empty", "-m", "c"]);
  git(work, ["push", "-q", bare, "trunk"]);
  git(work, ["remote", "add", "origin", bare]);
  git(work, ["remote", "add", "gone", join(top, "missing.git")]);
  const tip = git(work, ["rev-parse", "HEAD"]);
  const sha = "a".repeat(40);
  const listing = `printf 'ref: refs/heads/main\\tHEAD\\r\\n${sha}\\tHEAD\\r\\n'`;
  const fakes: [string, string, string][] = [
    ["slow", "exec sleep 6", "a run past 5 s"],
    ["crlf", listing, "CRLF lines"],
    ["bad-out", `printf 'ref: refs/heads/\\377\\tHEAD\\n${sha}\\tHEAD\\n'`, "stdout not UTF-8"],
    ["exit", `${listing}; exit 3`, "a failing run"],
    ["upper", `printf 'ref: refs/heads/x\\tHEAD\\n${sha.toUpperCase()}\\tHEAD\\n'`, "upper case"],
  ];
  const cases: [string, string, Record<string, string>][] = [
    ["origin", "the bare repository", ENV],
    ["gone", "a missing repository", ENV],
    ["nowhere", "an unknown remote", ENV],
    ...fakes.map(([name, body, why]): [string, string, Record<string, string>] => [
      "origin",
      why,
      { ...ENV, PATH: `${fakeGit(name, body)}:${ENV.PATH}` },
    ]),
  ];
  for (const [remote, why, env] of cases) {
    const [expected] = python([["ls-remote", work, remote]], env);
    assert.deepEqual(advertised(advertisedHead(spawnExec, work, env, remote)), expected, why);
  }
  assert.deepEqual(advertised(advertisedHead(spawnExec, work, ENV, "origin")), ["trunk", tip]);
  // Python reads stderr strictly as well: invalid bytes there make it None, so the port defers.
  const noisy = `${listing}; printf '\\377' >&2`;
  const env = { ...ENV, PATH: `${fakeGit("bad-err", noisy)}:${ENV.PATH}` };
  assert.deepEqual(python([["ls-remote", work, "origin"]], env), [[null, null]]);
  assert.equal(
    ported(() => advertisedHead(spawnExec, work, env, "origin")),
    DEFERRED,
  );
});
