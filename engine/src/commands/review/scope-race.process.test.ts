// Recheck late receipts and admission inputs under the reviews and writer locks without changing the other writer's ledger.
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  existsSync,
  copyFileSync,
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { after, test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../../tooling/process-timeout.fixture.ts";
import { stateTree } from "../../slice-router/host-shape/tree.ts";
import { resetWrite, writeGuard } from "../../slice-router/wrote.ts";
import {
  ReviewsLockBudget,
  reviewsLockBudget,
  underReviewsLock,
  type ReviewsLock,
} from "./reviews-lock.ts";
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
function raced(
  ref: string,
  meanwhile: Meanwhile,
  writing?: Meanwhile,
  seed?: (path: string) => void,
) {
  const { dir, path } = ledger();
  seed?.(path);
  const mine: Record<string, string> = { ...env };
  let left: unknown;
  const locks: ReviewsLock = {
    lock: (name, work) => {
      if (name.endsWith(".write.lock.sqlite")) {
        writing?.(path, mine);
        return reviewsLockBudget(mine).lock(name, work);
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
      {
        cwd: repo,
        env: { ...env, AO_ENGINE: "python" },
        input,
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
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

const usage = '{"event":"usage"}\n';
function onRead(mine: Record<string, string>, get: () => void) {
  // readReviewLines looks up the integer limit after the scan opens the ledger.
  Object.defineProperty(mine, "PYTHONINTMAXSTRDIGITS", { get });
}

for (const suffix of [".order", ".rollup", ".usage.jsonl"])
  for (const phase of ["wait", "read"])
    void test(`scope defers on ${suffix} during ${phase}`, () => {
      const run = raced("item 1", (path, mine) => {
        const add = () => writeFileSync(path + suffix, "");
        appendFileSync(path, usage);
        if (phase === "wait") add();
        else onRead(mine, add);
      });
      assert.equal(run.result.status, "defer");
      assert.equal(readFileSync(run.path, "utf8"), usage);
    });

const archive = ".archive-0000000000000001";
for (const [name, suffix, rewrite] of [
  ["active append", "", false],
  ["added archive", archive, false],
  ["same-size active rewrite", "", true],
  ["same-size archive rewrite", archive, true],
] as const)
  void test(`scope sees a conflicting ${name} at writer admission`, () => {
    const other = ledger().path;
    scope("item 1", "low")(other);
    const text = readFileSync(other, "utf8");
    const setup = (path: string) => {
      if (rewrite) writeFileSync(path + suffix, text.replaceAll("item", "else"));
    };
    const run = raced(
      "item 1",
      append(""),
      (path) => {
        if (rewrite) renameSync(other, path + suffix);
        else appendFileSync(path + suffix, text);
      },
      setup,
    );
    assert.ok(
      run.result.status === "handled" && run.result.exitCode === 1,
      JSON.stringify(run.result),
    );
    assert.ok(run.result.stdout.includes("original effective author"));
    assert.equal(readFileSync(run.path, "utf8"), suffix ? "" : text);
    if (suffix) assert.equal(readFileSync(run.path + suffix, "utf8"), text);
  });

for (const change of ["none", "append", "rotate"])
  void test(`scope reads only changed history under both locks (${change})`, () => {
    let writes = 0;
    const reads: number[] = [];
    const run = raced(
      "item 1",
      (_, mine) =>
        onRead(mine, () => {
          reads.push(writes);
        }),
      (path) => {
        writes++;
        if (change !== "none") appendFileSync(path, usage);
        if (change === "rotate") renameSync(path, path + archive);
      },
    );
    assert.ok(
      run.result.status === "handled" && run.result.exitCode === 0,
      JSON.stringify(run.result),
    );
    assert.equal(writes, 1);
    assert.deepEqual(reads, change === "none" ? [] : [1]);
    const rows = readFileSync(run.path, "utf8").trim().split("\n");
    assert.equal(rows.length, change === "append" ? 2 : 1);
    assert.ok(rows.at(-1)?.includes('"event":"implementation"') === true);
    if (change === "rotate") assert.equal(readFileSync(run.path + archive, "utf8"), usage);
  });

for (const change of ["append", "rewrite", "link"])
  void test(`scope refuses an external ${change} during the locked read`, () => {
    const target = ledger().path;
    const run = raced("item 1", append(usage), (path, mine) => {
      onRead(mine, () => {
        if (change === "append") appendFileSync(path, usage);
        if (change === "rewrite") writeFileSync(path, usage.replace("usage", "other"));
        if (change === "link") {
          renameSync(path, path + ".saved");
          symlinkSync(target, path);
        }
      });
    });
    assert.ok(
      run.result.status === "handled" && run.result.exitCode === 1,
      JSON.stringify(run.result),
    );
    assert.ok(run.result.stdout.includes("rerun scope"));
    assert.equal(readFileSync(target, "utf8"), "");
    if (change === "link") assert.equal(readFileSync(run.path + ".saved", "utf8"), usage);
    else
      assert.equal(
        readFileSync(run.path, "utf8"),
        change === "append" ? usage.repeat(2) : usage.replace("usage", "other"),
      );
  });

void test("scope refuses a change to the prepared ref_shadow", () => {
  const other = ledger().path;
  scope("github.com/acme/widget#12", "low")(other);
  const prior = readFileSync(other, "utf8").replace(head, "a".repeat(40));
  const run = raced("acme/widget#12", append(""), append(prior));
  assert.ok(
    run.result.status === "handled" && run.result.exitCode === 1,
    JSON.stringify(run.result),
  );
  assert.ok(run.result.stdout.includes("rerun scope"));
  assert.equal(readFileSync(run.path, "utf8"), prior);
});

const waitingWriter = String.raw`
import sqlite3, sys
from pathlib import Path
path = sys.argv[1]
db = sqlite3.connect(path + ".write.lock.sqlite", timeout=0)
try:
    db.execute("BEGIN IMMEDIATE")
except sqlite3.OperationalError as err:
    assert err.sqlite_errorcode == sqlite3.SQLITE_BUSY
    Path(path + ".waiting").touch()
    db.execute("PRAGMA busy_timeout=15000")
    db.execute("BEGIN IMMEDIATE")
with open(path, "a") as ledger:
    ledger.write(sys.argv[2])
db.commit()
`;

void test("a second process waits for the locked read and appends after scope", async () => {
  let done: Promise<number | null> | undefined;
  const run = raced("item 1", append(usage), (path, mine) => {
    onRead(mine, () => {
      const child = spawn("python3", ["-c", waitingWriter, path, usage], {
        env,
        timeout: PROCESS_HANG_TIMEOUT_MS,
      });
      done = new Promise((resolveExit) => child.once("exit", resolveExit));
      const deadline = Date.now() + 15000;
      const pause = new Int32Array(new SharedArrayBuffer(4));
      while (!existsSync(path + ".waiting") && Date.now() < deadline) Atomics.wait(pause, 0, 0, 10);
    });
  });
  assert.equal(await done, 0);
  assert.ok(existsSync(run.path + ".waiting"));
  assert.ok(run.result.status === "handled" && run.result.exitCode === 0);
  const rows = readFileSync(run.path, "utf8").trim().split("\n");
  assert.equal(rows.length, 3);
  assert.equal(rows[0], usage.trim());
  assert.ok(rows[1]?.includes('"event":"implementation"') === true);
  assert.equal(rows[2], usage.trim());
});

void test("scope bounds a busy reviews lock by default", () => {
  const { path } = ledger();
  const where = { cwd: repo, env: { ...env, AO_REVIEWS_LOCK_TIMEOUT_MS: "5" } };
  const row = { ...receipt, ref: "item 1" };
  // Bound the child even if a regression removes the lock budget entirely.
  const script = `
    import { recordScope } from "./scope-store.ts";
    const data = JSON.parse(process.argv[1]);
    const result = recordScope(data.path, { map: new Map(), text: "" }, data.where, data.row, data.now, []);
    process.stdout.write(JSON.stringify(result));
  `;
  const data = JSON.stringify({ path, where, row, now });
  const child = underReviewsLock(path, undefined, () =>
    spawnSync(process.execPath, ["--input-type=module", "-e", script, data], {
      cwd: import.meta.dirname,
      env,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    }),
  );
  assert.equal(child.status, 0, child.stderr);
  assert.ok(child.stdout.includes("reviews lock busy for >0.005s"));
  assert.equal(readFileSync(path, "utf8"), "");
});

const pythonAdmission = String.raw`
import sys
sys.path.insert(0, sys.argv[1])
import orch
admission = orch._sibling_module("orch_identity_admission")
original = admission.validate_effect
def inject(*args, **kwargs):
    with open(sys.argv[2], "wb") as target:
        target.write(sys.stdin.buffer.read())
    return original(*args, **kwargs)
admission.validate_effect = inject
sys.exit(orch.main(sys.argv[3:]))
`;

const assets = join(box, "assets.yaml");
const config = readFileSync(join(repo, ".git/config"), "utf8");
git("update-ref", "refs/remotes/origin/main", head);
git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
for (const [change, file, replacement] of [
  ["metadata", assets, "version: 1\nupdated: 2026-11-01\nfollowups: []\n"],
  ["numeric policy", assets, "version: 1.0\n"],
  ["instructions", "AGENTS.md", "# Changed\n"],
  ["checkout policy", ".agents/orchestration.md", "# Changed\n"],
  ["HEAD", ".git/HEAD", base + "\n"],
  ["fetch", ".git/refs/remotes/origin/main", base + "\n"],
  ["remote", ".git/config", config.replace("acme/widget", "acme/different")],
  ["Git config", ".git/config", config + "[core]\n filemode = false\n"],
  ["assets policy", assets, "preferences:\n  review:\n    enabled: true\n"],
] as const)
  void test(`scope matches Python on late ${change} changes`, (t) => {
    writeFileSync(assets, "version: 1\n");
    const filePath = resolve(repo, file);
    mkdirSync(resolve(filePath, ".."), { recursive: true });
    const before = existsSync(filePath) ? readFileSync(filePath) : undefined;
    const restore = () =>
      before ? writeFileSync(filePath, before) : rmSync(filePath, { force: true });
    t.after(restore);
    const { path } = ledger();
    const argv = [
      "scope",
      "--base",
      base,
      "--head",
      head,
      "--ref",
      "item 1",
      "--ledger",
      path,
      "--assets",
      assets,
      "--author-role",
      receipt.role,
      "--author",
      "claude:claude-opus-5-5@high",
    ];
    const py = spawnSync("python3", ["-c", pythonAdmission, scripts, filePath, ...argv], {
      cwd: repo,
      env: { ...env, AO_ENGINE: "python" },
      input: replacement,
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
    const allowed = change === "metadata";
    assert.equal(py.status, allowed ? 0 : 1, py.stderr + py.stdout);
    if (allowed) writeFileSync(path, "");
    else assert.ok(py.stdout.includes("identity evidence changed"), py.stdout);
    restore();
    const budget = reviewsLockBudget(env);
    const lock = budget.lock.bind(budget);
    t.mock.method(ReviewsLockBudget.prototype, "lock", (name: string, work: () => unknown) => {
      return lock(name, () => {
        if (name.endsWith(".write.lock.sqlite")) writeFileSync(filePath, replacement);
        return work();
      });
    });
    const result = runScopeCommand(argv.slice(1), { cwd: repo, env });
    assert.deepEqual(result, {
      status: "handled",
      exitCode: py.status,
      stdout: py.stdout,
      stderr: py.stderr,
    });
    assert.equal(readFileSync(path, "utf8").split("\n").length, allowed ? 2 : 1);
  });
