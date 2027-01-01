// Mutant-killing race guards for native scope admission under the reviews and writer locks.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  appendFileSync,
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { after, test } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { reviewsLockBudget, underReviewsLock, type ReviewsLock } from "./reviews-lock.ts";
import { runScopeCommand } from "./scope-cli.ts";
import { recordScope } from "./scope-store.ts";

const box = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-scope-race-guards-"));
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
const usage = '{"event":"usage"}\n';

function onRead(mine: Record<string, string>, get: () => void) {
  Object.defineProperty(mine, "PYTHONINTMAXSTRDIGITS", {
    configurable: true,
    get,
  });
}

function conflictLine(ref: string): string {
  const other = ledger().path;
  const res = runScopeCommand(
    [
      "--base",
      base,
      "--head",
      head,
      "--ref",
      ref,
      "--ledger",
      other,
      "--author-role",
      "implementer",
      "--author",
      "claude:claude-opus-5-5@low",
    ],
    { cwd: repo, env },
  );
  assert.equal(res.status, "handled", JSON.stringify(res));
  return readFileSync(other, "utf8");
}

void test("scope refuses a conflicting receipt appended during the unlocked read", () => {
  const { path } = ledger();
  const conflict = conflictLine("item 1");
  const mine: Record<string, string> = { ...env };
  let fired = 0;
  onRead(mine, () => {
    if (fired++ === 0) appendFileSync(path, conflict);
  });
  const result = recordScope(
    path,
    { map: new Map(), text: "" },
    { cwd: repo, env: mine },
    { ...receipt, ref: "item 1" },
    now,
    ["action: ok"],
  );
  assert.equal(fired > 0, true);
  assert.ok(result.status === "handled" && result.exitCode === 1, JSON.stringify(result));
  assert.ok(result.stdout.includes("original effective author"), result.stdout);
  assert.equal(readFileSync(path, "utf8"), conflict);
});

void test("scope refuses a symlinked ledger retargeted before admission", () => {
  const targetA = ledger().path;
  const targetB = ledger().path;
  const linkPath = join(box, `link-before-${String(ledgers++)}.jsonl`);
  symlinkSync(targetA, linkPath);
  const mine: Record<string, string> = { ...env };
  const locks: ReviewsLock = {
    lock: (name, work) => {
      if (name.endsWith(".write.lock.sqlite")) return reviewsLockBudget(mine).lock(name, work);
      rmSync(linkPath);
      symlinkSync(targetB, linkPath);
      return underReviewsLock(targetA, undefined, work);
    },
  };
  const result = recordScope(
    linkPath,
    { map: new Map(), text: "" },
    { cwd: repo, env: mine },
    { ...receipt, ref: "item 1" },
    now,
    ["action: ok"],
    locks,
  );
  assert.ok(result.status === "handled" && result.exitCode === 1, JSON.stringify(result));
  assert.ok(result.stdout.includes("ledger path changed; rerun scope"), result.stdout);
  assert.equal(readFileSync(targetA, "utf8"), "");
  assert.equal(readFileSync(targetB, "utf8"), "");
});

void test("scope refuses a symlinked ledger retargeted during the locked read", () => {
  const targetA = ledger().path;
  const targetB = ledger().path;
  const linkPath = join(box, `link-read-${String(ledgers++)}.jsonl`);
  symlinkSync(targetA, linkPath);
  const mine: Record<string, string> = { ...env };
  const locks: ReviewsLock = {
    lock: (name, work) => {
      if (name.endsWith(".write.lock.sqlite")) {
        onRead(mine, () => {
          rmSync(linkPath);
          symlinkSync(targetB, linkPath);
        });
        return reviewsLockBudget(mine).lock(name, work);
      }
      appendFileSync(targetA, usage);
      return underReviewsLock(targetA, undefined, work);
    },
  };
  const result = recordScope(
    linkPath,
    { map: new Map(), text: "" },
    { cwd: repo, env: mine },
    { ...receipt, ref: "item 1" },
    now,
    ["action: ok"],
    locks,
  );
  assert.ok(result.status === "handled" && result.exitCode === 1, JSON.stringify(result));
  assert.ok(result.stdout.includes("ledger changed; rerun scope"), result.stdout);
  assert.equal(readFileSync(targetA, "utf8"), usage);
  assert.equal(readFileSync(targetB, "utf8"), "");
});

void test("scope defers when a .rollup file appears with no other ledger change", () => {
  const { path } = ledger();
  const mine: Record<string, string> = { ...env };
  const locks: ReviewsLock = {
    lock: (name, work) => {
      if (name.endsWith(".write.lock.sqlite")) return reviewsLockBudget(mine).lock(name, work);
      writeFileSync(path + ".rollup", "");
      return underReviewsLock(realpathSync(path), undefined, work);
    },
  };
  const result = recordScope(
    path,
    { map: new Map(), text: "" },
    { cwd: repo, env: mine },
    { ...receipt, ref: "item 1" },
    now,
    ["action: ok"],
    locks,
  );
  assert.equal(result.status, "defer", JSON.stringify(result));
  assert.equal(readFileSync(path, "utf8"), "");
});

void test("scope exits 1 instead of deferring when the writer lock times out", () => {
  const { path } = ledger();
  const where = { cwd: repo, env: { ...env, AO_REVIEWS_LOCK_TIMEOUT_MS: "5" } };
  const row = { ...receipt, ref: "item 1" };
  const script = `
    import { recordScope } from "./scope-store.ts";
    const data = JSON.parse(process.argv[1]);
    const result = recordScope(data.path, { map: new Map(), text: "" }, data.where, data.row, data.now, []);
    process.stdout.write(JSON.stringify(result));
  `;
  const data = JSON.stringify({ path, where, row, now });
  const child = reviewsLockBudget(env).lock(`${realpathSync(path)}.write.lock.sqlite`, () =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script, data], {
      cwd: import.meta.dirname,
      env,
      encoding: "utf8",
      timeout: 15000,
    }),
  );
  assert.equal(child.status, 0, child.stderr);
  const parsed = JSON.parse(child.stdout) as { status: string; exitCode?: number; stdout?: string };
  assert.equal(parsed.status, "handled", child.stdout);
  assert.equal(parsed.exitCode, 1, child.stdout);
  assert.ok(
    parsed.stdout !== undefined && parsed.stdout.includes("busy for >0.005s"),
    child.stdout,
  );
  assert.ok(parsed.stdout.includes("rerun scope"), child.stdout);
  assert.equal(readFileSync(path, "utf8"), "");
});

void test("scope waits for reviews and writer locks with separate acquisition budgets", (t) => {
  const { path } = ledger();
  let reviews = tryLockDb(`${path}.reviews.lock.sqlite`);
  let writer = tryLockDb(`${path}.write.lock.sqlite`);
  assert.ok(reviews);
  assert.ok(writer);
  t.after(() => {
    reviews?.release();
    writer?.release();
  });

  let elapsed = 0;
  t.mock.method(Math, "random", () => 0.5);
  t.mock.method(performance, "now", () => elapsed);
  t.mock.method(Atomics, "wait", (_a: unknown, _i: unknown, _v: unknown, ms: number) => {
    elapsed += ms;
    if (elapsed >= 45_000 && reviews) {
      reviews.release();
      reviews = undefined;
    }
    if (elapsed >= 65_000 && writer) {
      writer.release();
      writer = undefined;
    }
    return "timed-out";
  });

  const row = { ...receipt, ref: "item 1" };
  const result = recordScope(path, { map: new Map(), text: "" }, { cwd: repo, env }, row, now, []);
  assert.equal(result.status, "handled", JSON.stringify(result));
  assert.equal(result.exitCode, 0, result.stdout);
  assert.ok(elapsed >= 65_000);
  assert.equal(readFileSync(path, "utf8").trim().split("\n").length, 1);
  assert.ok(readFileSync(path, "utf8").includes('"event":"implementation"'));
});
