import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { releaseCommit } from "./commit.ts";
import { planRelease, type Release } from "./plan.ts";
import {
  ARCHIVE,
  baseFiles,
  fixture,
  fragment,
  legacyRelease,
  LOG,
  PINS,
  pinsFor,
  PLUGIN,
  release0144,
  scratch,
  SKILL,
  TARGETS,
  treeFiles,
  WEIGHTS,
  type Files,
  type Scratch,
} from "./scratch-repo.process.test.ts";

const LOG_START = "# Orchestrator changelog\n\nIntro.\n\n## 1.2.3\n\n- Earlier.\n";

function release(s: Scratch, cut: string, stable: string): Release {
  const plan = planRelease(s.repo, cut, stable);
  if (plan.kind !== "release") assert.fail(`expected a release, got ${plan.kind}`);
  return plan;
}

function simple(s: Scratch, stableFiles = baseFiles("1.2.3", LOG_START)) {
  const prev = s.commit({
    ...baseFiles("1.2.3", LOG_START),
    "changes/old.md": fragment("patch", "- Old."),
  });
  const stable = s.commit(stableFiles, [prev], legacyRelease("1.2.3", prev));
  s.tag("v1.2.3", stable);
  const cut = s.commit(
    {
      ...baseFiles("1.2.3", LOG_START),
      [WEIGHTS]: "{}\n",
      "changes/new.md": fragment("patch", "- New."),
    },
    [stable],
  );
  return { stable, cut, plan: release(s, cut, stable) };
}

void test("builds the 0.144.3 release commit on the stable tip and the cut", (t) => {
  const { s, stable, cut } = release0144(t);
  const commit = releaseCommit(s.repo, release(s, cut, stable), fixture("expected/engine.txt"));
  assert.equal(s.git("show", "-s", "--format=%P", commit), `${stable} ${cut}`);
  assert.equal(s.git("show", "-s", "--format=%B", commit), `Release v0.144.3 (cut ${cut})`);
  const show = (path: string) => s.show(commit, path);
  assert.equal(show(SKILL), fixture("expected/skill-head.txt"));
  assert.equal(show(PLUGIN), fixture("expected/plugin.txt"));
  assert.equal(show(LOG), fixture("expected/changelog.txt"));
  assert.equal(show(PINS), fixture("expected/engine.txt"));
  assert.deepEqual(treeFiles(s, commit, ".github"), []);
  assert.equal(
    s.git("rev-parse", `${commit}:${WEIGHTS}`),
    s.git("rev-parse", `${stable}:${WEIGHTS}`),
  );
  const changed = s.git("diff", "--name-only", "--no-renames", cut, commit).split("\n");
  assert.deepEqual(changed, [PLUGIN, ".github/workflows/ci.yml", SKILL, LOG, PINS, WEIGHTS]);
});

void test("gives the same commit for the same inputs, authored and dated as the cut's committer", (t) => {
  const s = scratch(t);
  const { cut, plan } = simple(s);
  const first = releaseCommit(s.repo, plan, pinsFor("1.2.4"));
  const hostile = { TZ: "Asia/Tokyo", GIT_AUTHOR_NAME: "x", GIT_COMMITTER_DATE: "2001-01-01" };
  t.after(() => {
    for (const key of Object.keys(hostile)) Reflect.deleteProperty(process.env, key);
  });
  Object.assign(process.env, hostile);
  s.git("config", "commit.gpgSign", "true");
  s.git("config", "gpg.program", "false");
  s.git("config", "i18n.commitEncoding", "ISO-8859-1");
  assert.equal(releaseCommit(s.repo, plan, pinsFor("1.2.4")), first);
  const who = (format: string, commit: string) =>
    s.git("show", "-s", `--format=${format}`, "--date=raw", commit);
  const committer = who("%cn <%ce> %cd", cut);
  assert.equal(who("%an <%ae> %ad|%cn <%ce> %cd", first), `${committer}|${committer}`);
  assert.doesNotMatch(s.git("cat-file", "commit", first), /^(?:encoding|gpgsig) /mu);
});

void test("carries the changelog volumes and the suite weights of the stable tip", (t) => {
  const s = scratch(t);
  const files: Files = { ...baseFiles("1.2.3", LOG_START), [`${ARCHIVE}1.0.0.md`]: "volume\n" };
  delete files[WEIGHTS];
  const { stable, plan } = simple(s, files);
  const commit = releaseCommit(s.repo, plan, pinsFor("1.2.4"));
  assert.equal(
    s.git("rev-parse", `${commit}:${ARCHIVE}1.0.0.md`),
    s.git("rev-parse", `${stable}:${ARCHIVE}1.0.0.md`),
  );
  assert.deepEqual(treeFiles(s, commit, WEIGHTS), []);
});

void test("leaves main, the worktree and the real index untouched", (t) => {
  const s = scratch(t, false);
  const { cut } = simple(s);
  s.git("update-ref", "refs/heads/main", cut);
  s.git("reset", "-q", "--hard", "main");
  writeFileSync(join(s.repo, "README.md"), "dirty\n");
  writeFileSync(join(s.repo, "staged.txt"), "staged\n");
  s.git("add", "staged.txt");
  const index = join(s.repo, ".git", "index");
  const state = () => [
    s.git("for-each-ref"),
    s.git("--no-optional-locks", "status", "--porcelain=v1"),
    readFileSync(index),
  ];
  const before = state();
  releaseCommit(s.repo, release(s, "main", "v1.2.3"), pinsFor("1.2.4"));
  assert.deepEqual(state(), before);
});

void test("refuses pins that do not name the release version and every target of the cut", (t) => {
  const s = scratch(t);
  const { plan } = simple(s);
  const good = pinsFor("1.2.4");
  for (const pins of [
    pinsFor("1.2.3"),
    pinsFor("1.2.4", TARGETS.slice(1)),
    pinsFor("1.2.4", ["linux-x64-musl", ...TARGETS.slice(1)]),
    pinsFor("1.2.4", [TARGETS[0] ?? "", ...TARGETS.slice(0, -1)]),
    pinsFor("1.2.4", TARGETS, "g"),
    good.slice(0, -1),
    good.replace(" ", "  "),
    `${good}\n`,
    `${good}1.2.4 ${TARGETS[0] ?? ""} ${"b".repeat(64)}`,
    `${good}garbage`,
  ])
    assert.throws(
      () => releaseCommit(s.repo, plan, pins),
      /engine\.txt: expected one "1\.2\.4 <target> <sha256>" row/u,
      JSON.stringify(pins),
    );
  assert.match(releaseCommit(s.repo, plan, good), /^[0-9a-f]{40}$/u);
});

void test("refuses a cut whose engine.txt does not end in a newline", (t) => {
  const s = scratch(t);
  const { stable } = simple(s);
  const cut = s.commit(
    {
      ...baseFiles("1.2.3", LOG_START),
      [PINS]: pinsFor("1.2.3").slice(0, -1),
      "changes/new.md": fragment("patch", "- New."),
    },
    [stable],
  );
  assert.throws(
    () => releaseCommit(s.repo, release(s, cut, stable), pinsFor("1.2.4", TARGETS.slice(0, -1))),
    new RegExp(`engine\\.txt at ${cut}: the last row has no newline`, "u"),
  );
});
