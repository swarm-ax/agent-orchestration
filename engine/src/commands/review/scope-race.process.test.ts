// Recheck late receipts under the reviews lock without changing the other writer's ledger.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  copyFileSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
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
const now = "2026-12-01T00:00:00Z";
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
function raced(ref: string, meanwhile: Meanwhile, writing?: Meanwhile) {
  const { dir, path } = ledger();
  const mine: Record<string, string> = { ...env };
  let left: unknown;
  const locks: ReviewsLock = {
    lock: (name, work) => {
      if (name.endsWith(".write.lock.sqlite")) {
        writing?.(path, mine);
        return work();
      }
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
    now,
    ["action: ok"],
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
  ["a ledger that no longer reads", "a b", append("{bad\n")],
  [
    "a write that defers",
    "a b",
    (_, mine) => {
      const state = join(env.HOME, ".local/state/agent-orchestration");
      mkdirSync(state, { recursive: true });
      writeFileSync(join(state, "host-id"), "");
      delete mine.AO_HOST_ID;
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

const scripts = resolve(import.meta.dirname, "../../../../skills/agent-orchestration/scripts");
const pythonRace = String.raw`
import sys
sys.path.insert(0, sys.argv[1])
import orch
lock = orch._reviews_lock
def inject(path):
    with open(path, "ab") as ledger:
        ledger.write(sys.stdin.buffer.read())
    return lock(path)
orch._reviews_lock = inject
sys.exit(orch.main(sys.argv[2:]))
`;

for (const effort of ["high", "low"])
  void test(`scope matches Python when two late receipts have high and ${effort} effort`, () => {
    const row = {
      ...receipt,
      ref: "a-b",
      ref_identity: { version: 1, kind: "local", namespace: "widget", local_id: "a b" },
    };
    const input = `${JSON.stringify(row)}\n${JSON.stringify({ ...row, effort })}\n`;
    const run = raced("a b", append(input));
    const { path } = ledger();
    const py = spawnSync(
      "python3",
      [
        "-c",
        pythonRace,
        scripts,
        "scope",
        "--base",
        base,
        "--head",
        head,
        "--ref",
        "a b",
        "--ledger",
        path,
        "--author-role",
        receipt.role,
        "--author",
        "claude:claude-opus-5-5@high",
        "--now",
        now,
      ],
      { cwd: repo, env: { ...env, AO_ENGINE: "python" }, input, encoding: "utf8", timeout: 15000 },
    );
    assert.equal(py.status, effort === "high" ? 0 : 1, py.stderr);
    assert.equal(py.stderr, "");
    assert.deepEqual(run.result, {
      status: "handled",
      exitCode: py.status,
      stdout: py.stdout,
      stderr: py.stderr,
    });
    assert.deepEqual(run.after, run.left);
    assert.deepEqual(readFileSync(path), Buffer.from(input));
    assert.deepEqual(readFileSync(run.path), readFileSync(path));
    assert.equal(writeGuard(["scope"]), undefined);
  });

void test("scope refuses a retargeted ledger and asks for a rerun", () => {
  const target = ledger().path;
  const run = raced("item", (path) => {
    rmSync(path);
    symlinkSync(target, path);
  });
  assert.ok(run.result.status === "handled" && run.result.stdout.includes("rerun scope"));
  assert.equal(readFileSync(target, "utf8"), "");
});

void test("scope reads a conflicting append at write admission under the same reviews lock", () => {
  const other = ledger().path;
  scope("item 1", "low")(other);
  const text = readFileSync(other, "utf8");
  const run = raced("item 1", append(""), append(text));
  assert.equal(run.result.status === "handled" && run.result.exitCode, 1);
  assert.equal(readFileSync(run.path, "utf8"), text);
});
