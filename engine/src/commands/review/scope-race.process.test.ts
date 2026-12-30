// A ledger that changes between `scope`'s first read and its reviews lock: the late decision is the
// early one, so it defers with the tree as the other writer left it.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
  copyFileSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { stateTree } from "../../slice-router/host-shape/tree.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import { underReviewsLock, type ReviewsLock } from "./reviews-lock.ts";
import { runScopeCommand } from "./scope-cli.ts";
import { recordScope } from "./scope-store.ts";

const box = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-scope-race-"));
after(() => rmSync(box, { recursive: true, force: true }));
const repo = join(box, "widget");
mkdirSync(repo);
const env = {
  PATH: process.env.PATH ?? "",
  HOME: join(box, "home"),
  AO_HOST_ID: "fixture",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_AUTHOR_NAME: "f",
  GIT_AUTHOR_EMAIL: "f@example.invalid",
  GIT_COMMITTER_NAME: "f",
  GIT_COMMITTER_EMAIL: "f@example.invalid",
};
const git = (...args: string[]) =>
  execFileSync("git", args, { cwd: repo, env, encoding: "utf8" }).trim();
git("init", "-q", "-b", "main", "--template=");
git("commit", "-q", "--allow-empty", "-m", "base");
const base = git("rev-parse", "HEAD");
git("commit", "-q", "--allow-empty", "-m", "head");
const head = git("rev-parse", "HEAD");
git("remote", "add", "origin", "https://github.com/acme/widget.git");

let ledgers = 0;
function ledger(): { dir: string; path: string } {
  const dir = join(box, `run-${String(ledgers++)}`);
  mkdirSync(dir);
  const path = join(dir, "ledger.jsonl");
  writeFileSync(path, "");
  underReviewsLock(realpathSync(path), undefined, () => undefined);
  // The write lock is the same one-table guard database.
  copyFileSync(`${path}.reviews.lock.sqlite`, `${path}.write.lock.sqlite`);
  return { dir, path };
}
const receipt = {
  event: "implementation",
  repo: "widget",
  base,
  head,
  role: "implementer",
  provider: "claude",
  model: "claude-opus-5-5",
  effort: "high",
  family: "anthropic",
};

/** `scope --ref ref`, with `meanwhile` run after its first read and before it takes the lock. */
type Meanwhile = (path: string, mine: Record<string, string>) => void;
function raced(ref: string, meanwhile: Meanwhile) {
  const { dir, path } = ledger();
  const mine: Record<string, string> = { ...env };
  let left: unknown;
  const locks: ReviewsLock = {
    lock: (_, work) => {
      meanwhile(path, mine);
      left = stateTree(dir);
      resetWrite();
      return underReviewsLock(realpathSync(path), undefined, work);
    },
  };
  const result = recordScope(
    path,
    { map: new Map(), text: "" },
    { cwd: repo, env: mine },
    { ...receipt, ref },
    "2026-12-01T00:00:00Z",
    [],
    locks,
  );
  return { result, left, after: stateTree(dir), path };
}

const scope = (ref: string, effort: string) => (path: string) => {
  const argv = [
    "--base",
    base,
    "--head",
    head,
    "--ref",
    ref,
    "--ledger",
    path,
    "--author-role",
    "implementer",
    "--author",
    `claude:claude-opus-5-5@${effort}`,
  ];
  const other = runScopeCommand(argv, { cwd: repo, env });
  assert.equal(other.status, "handled", JSON.stringify(other));
};
const append = (text: string) => (path: string) => {
  appendFileSync(path, text);
};

const LATE: readonly (readonly [string, string, Meanwhile])[] = [
  ["another label filed under the same key", "a b", scope("a-b", "high")],
  [
    "a lockless row naming the key",
    "a-b",
    append(`${JSON.stringify({ event: "select", repo: "widget", ref: "a b" })}\n`),
  ],
  [
    "two receipts for the range",
    "a b",
    append(
      `${JSON.stringify({
        ...receipt,
        ref: "a-b",
        ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: "a b" },
      })}\n`.repeat(2),
    ),
  ],
  ["a ledger that no longer reads", "a b", append("{bad\n")],
  [
    "a write that defers",
    "a b",
    (_, mine) => {
      const state = join(box, "unreadable-host");
      const hostDir = join(state, "agent-orchestration");
      mkdirSync(hostDir, { recursive: true });
      writeFileSync(join(hostDir, "host-id"), Buffer.from([0xff]));
      delete mine.AO_HOST_ID;
      mine.XDG_STATE_HOME = state;
    },
  ],
];
for (const [name, ref, meanwhile] of LATE)
  void test(`scope defers under the lock on ${name}`, () => {
    const run = raced(ref, meanwhile);
    assert.equal(run.result.status, "defer", JSON.stringify(run.result));
    assert.deepEqual(run.after, run.left);
    assert.equal(writeGuard(["scope"]), undefined);
  });

void test("scope answers a late receipt for the same label as Python does", () => {
  const same = raced("item 1", scope("item 1", "high"));
  const other = raced("item 1", scope("item 1", "low"));
  assert.deepEqual(
    [same, other].map((run) => run.result.status === "handled" && run.result.exitCode),
    [0, 1],
  );
  for (const run of [same, other])
    assert.equal(readFileSync(run.path, "utf8").split("\n").length, 2);
});
