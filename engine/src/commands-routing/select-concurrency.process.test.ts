// Concurrency and tail-guard tests for E3-select (issue #618).
// Spawns real child processes against a temp sandbox (HOME/XDG_STATE_HOME/XDG_CACHE_HOME)
// and uses the `beforeLock` hook signal plus a deterministic `reviews.lock.sqlite` holder to
// control the race window between the outside-lock read and the under-lock tail check.
import assert from "node:assert/strict";
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";

import type { RoutingEnv, RoutingResult } from "./types.ts";

const ENTRY_URL = new URL("./entry.ts", import.meta.url).href;
const LOCK_DB_URL = new URL("../commands/shared/lock-db.ts", import.meta.url).href;
const STATE_FILES_URL = new URL("../commands/landing/forge/state-files.ts", import.meta.url).href;
const ORCH_PY = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");

const ASSETS = [
  "version: 1",
  "providers:",
  "  - id: claude",
  "    status: ok",
  "  - id: codex",
  "    status: ok",
  "",
].join("\n");

const BASE_ARGS = [
  "--role",
  "reviewer",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--repo",
  "orchard",
];

type Sandbox = {
  root: string;
  ledger: string;
  env: RoutingEnv;
  cleanup: () => void;
};

function createSandbox(): Sandbox {
  const root = mkdtempSync(join(tmpdir(), "select-concurrency-"));
  const home = join(root, "home");
  const work = join(root, "work");
  for (const dir of [home, work]) mkdirSync(dir);
  const assetsPath = join(home, "assets.yaml");
  const ledger = join(home, "ledger.jsonl");
  writeFileSync(assetsPath, ASSETS);
  writeFileSync(ledger, "");
  const env: Record<string, string | undefined> = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    XDG_CACHE_HOME: join(home, "cache"),
    AGENT_ORCHESTRATION_ASSETS: assetsPath,
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    TZ: process.env.TZ,
    AO_HOST_ID: "test-host",
  };
  spawnSync("git", ["init", "-q"], { cwd: work, env });
  spawnSync("git", ["remote", "add", "origin", "https://github.com/acme/orchard.git"], {
    cwd: work,
    env,
  });
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  return {
    root,
    ledger,
    env: { cwd: work, assetsPath, repoRoot: work, env },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

function readLedgerRows(ledger: string): Record<string, unknown>[] {
  const text = readFileSync(ledger, "utf8").trim();
  if (text === "") return [];
  return text.split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
}

type LockHolder = {
  child: ChildProcess;
  append: (row: Record<string, unknown>) => Promise<void>;
  release: () => Promise<void>;
  kill: () => void;
};

/**
 * Spawns a child process that holds `reviews.lock.sqlite` until told to release,
 * and can append rows to `ledger.jsonl` while holding the lock.
 */
async function holdReviewsLock(ledger: string): Promise<LockHolder> {
  const real = realpathSync.native(ledger);
  const script = `
    import { appendFileSync, closeSync, constants, openSync } from "node:fs";
    import { createInterface } from "node:readline";
    import { tryLockDb } from ${JSON.stringify(LOCK_DB_URL)};
    import { reviewsLockPath } from ${JSON.stringify(STATE_FILES_URL)};

    const ledger = ${JSON.stringify(real)};
    const lockPath = reviewsLockPath(ledger);
    try {
      closeSync(openSync(lockPath, constants.O_CREAT | constants.O_EXCL | constants.O_RDWR, 0o600));
    } catch (err) {
      if (err.code !== "EEXIST") throw err;
    }
    const handle = tryLockDb(lockPath);
    if (!handle) {
      process.stderr.write("failed to acquire lock\\n");
      process.exit(2);
    }
    process.stdout.write("LOCKED\\n");
    const rl = createInterface({ input: process.stdin });
    for await (const line of rl) {
      if (line.startsWith("APPEND:")) {
        appendFileSync(ledger, line.slice(7) + "\\n");
        process.stdout.write("APPENDED\\n");
      } else if (line === "RELEASE") {
        handle.release();
        process.stdout.write("RELEASED\\n");
        process.exit(0);
      }
    }
    handle.release();
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    stdio: ["pipe", "pipe", "pipe"],
  });

  const waiters: Array<(line: string) => void> = [];
  let buf = "";
  child.stdout.on("data", (chunk: Buffer) => {
    buf += chunk.toString("utf8");
    for (;;) {
      const idx = buf.indexOf("\n");
      if (idx === -1) break;
      const line = buf.slice(0, idx);
      buf = buf.slice(idx + 1);
      const next = waiters.shift();
      if (next !== undefined) next(line);
    }
  });

  const nextLine = (): Promise<string> =>
    new Promise((resolve, reject) => {
      waiters.push(resolve);
      child.once("exit", (code) => {
        if (code !== 0 && code !== null) reject(new Error(`lock-holder exited ${code}`));
      });
    });

  const first = await nextLine();
  assert.equal(first, "LOCKED");

  return {
    child,
    async append(row) {
      const p = nextLine();
      child.stdin.write(`APPEND:${JSON.stringify(row)}\n`);
      assert.equal(await p, "APPENDED");
    },
    async release() {
      const p = nextLine();
      child.stdin.write("RELEASE\n");
      assert.equal(await p, "RELEASED");
      await new Promise<void>((resolve) => child.once("close", () => resolve()));
    },
    kill() {
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    },
  };
}

type SelectChild = {
  child: ChildProcess;
  waitBeforeLock: (attempt?: number) => Promise<void>;
  proceed: () => void;
  result: Promise<RoutingResult>;
  kill: () => void;
};

/**
 * Spawns a child Node process that calls `runSelect(argv, env)` with a `beforeLock` hook emitting
 * `BEFORE_LOCK:<attempt>\n` right after its outside-lock read and before acquiring `reviews.lock.sqlite`.
 * When `gate` is true, each `beforeLock` call pauses until `proceed()` sends a byte on stdin.
 */
function spawnSelect(
  argv: readonly string[],
  routingEnv: RoutingEnv,
  options?: { gate?: boolean },
): SelectChild {
  const gate = options?.gate === true;
  const script = `
    import { Buffer } from "node:buffer";
    import { readSync } from "node:fs";
    import { runSelect } from ${JSON.stringify(ENTRY_URL)};
    const argv = ${JSON.stringify(argv)};
    const gate = ${JSON.stringify(gate)};
    const routingEnv = {
      ...${JSON.stringify(routingEnv)},
      selectHooks: {
        beforeLock: (attempt) => {
          process.stdout.write("BEFORE_LOCK:" + attempt + "\\n");
          if (gate) {
            const b = Buffer.allocUnsafe(1);
            for (;;) {
              try {
                if (readSync(0, b, 0, 1, null) > 0) break;
              } catch (err) {
                if (err && err.code === "EAGAIN") continue;
                throw err;
              }
            }
          }
        },
      },
    };
    const res = runSelect(argv, routingEnv);
    process.stdout.write("RESULT:" + JSON.stringify(res) + "\\n");
  `;
  const child = spawn(process.execPath, ["--input-type=module", "-e", script], {
    cwd: routingEnv.cwd,
    env: routingEnv.env,
    stdio: [gate ? "pipe" : "ignore", "pipe", "pipe"],
  });

  const seenAttempts = new Set<number>();
  const attemptWaiters = new Map<number, Array<() => void>>();

  const result = new Promise<RoutingResult>((resolve, reject) => {
    let out = "";
    let buf = "";
    let err = "";
    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      out += text;
      buf += text;
      for (;;) {
        const idx = buf.indexOf("\n");
        if (idx === -1) break;
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (line.startsWith("BEFORE_LOCK:")) {
          const attempt = Number(line.slice("BEFORE_LOCK:".length));
          seenAttempts.add(attempt);
          const list = attemptWaiters.get(attempt);
          if (list !== undefined) {
            attemptWaiters.delete(attempt);
            for (const wake of list) wake();
          }
        }
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      err += chunk.toString("utf8");
    });
    child.once("error", reject);
    child.once("close", (code) => {
      if (code !== 0) {
        reject(new Error(`select child exited ${code}: ${err}`));
        return;
      }
      const line = out.split("\n").find((l) => l.startsWith("RESULT:"));
      if (line === undefined) {
        reject(new Error(`missing RESULT line; stdout=${out} stderr=${err}`));
        return;
      }
      resolve(JSON.parse(line.slice("RESULT:".length)) as RoutingResult);
    });
  });

  return {
    child,
    waitBeforeLock(attempt = 0) {
      if (seenAttempts.has(attempt)) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const list = attemptWaiters.get(attempt) ?? [];
        list.push(resolve);
        attemptWaiters.set(attempt, list);
        child.once("close", (code) => {
          if (!seenAttempts.has(attempt))
            reject(new Error(`child exited (${code}) before BEFORE_LOCK:${attempt}`));
        });
      });
    },
    proceed() {
      child.stdin?.write("G");
    },
    result,
    kill() {
      if (child.exitCode === null && !child.killed) child.kill("SIGKILL");
    },
  };
}

await test("6 concurrent select --run-id auto on distinct PRs are all answered by the engine with no lost or duplicated rows", async () => {
  const box = createSandbox();
  const holder = await holdReviewsLock(box.ledger);
  const children: SelectChild[] = [];
  try {
    const refs = ["#101", "#102", "#103", "#104", "#105", "#106"];
    for (const ref of refs) {
      children.push(spawnSelect([...BASE_ARGS, "--ref", ref, "--run-id", "auto"], box.env));
    }
    await Promise.all(children.map((c) => c.waitBeforeLock(0)));
    await holder.release();

    const results = await Promise.all(children.map((c) => c.result));
    const handled = results.filter((r) => r.kind === "handled");
    assert.equal(
      handled.length,
      6,
      `expected all 6 concurrent selects to be answered by engine, got ${handled.length} handled and ${results.length - handled.length} deferred: ${JSON.stringify(results.map((r) => (r.kind === "defer" ? r.reason : r.exitCode)))}`,
    );
    for (const res of handled) {
      assert.equal(res.exitCode, 0);
    }

    const rows = readLedgerRows(box.ledger).filter((r) => r["event"] === "select-receipt");
    assert.equal(rows.length, 6, `expected 6 select-receipt rows, got ${rows.length}`);
    const recordedRefs = rows.map((r) => String(r["ref"])).sort();
    assert.deepEqual(recordedRefs, [...refs].sort());
    const runIds = new Set(rows.map((r) => String(r["run_id"])));
    assert.equal(runIds.size, 6, "expected 6 distinct run_ids");
  } finally {
    holder.kill();
    for (const c of children) c.kill();
    box.cleanup();
  }
});

await test("same explicit --run-id twice concurrently fails closed with one row and Python-equivalent outcome", async () => {
  const box = createSandbox();
  const holder = await holdReviewsLock(box.ledger);
  const children: SelectChild[] = [];
  try {
    const args = [...BASE_ARGS, "--ref", "#101", "--run-id", "fixed-run-42"];
    children.push(spawnSelect(args, box.env), spawnSelect(args, box.env));
    await Promise.all(children.map((c) => c.waitBeforeLock(0)));
    await holder.release();

    const results = await Promise.all(children.map((c) => c.result));
    const succeeded = results.filter((r) => r.kind === "handled" && r.exitCode === 0);
    assert.equal(succeeded.length, 1, `expected exactly 1 success, got ${succeeded.length}`);

    const other = results.find((r) => !(r.kind === "handled" && r.exitCode === 0));
    assert.ok(other !== undefined);

    const rows = readLedgerRows(box.ledger).filter((r) => r["event"] === "select-receipt");
    assert.equal(rows.length, 1, `expected exactly 1 select-receipt row, got ${rows.length}`);
    assert.equal(rows[0]?.["run_id"], "fixed-run-42");

    // Verify Python-equivalent outcome on the resulting ledger.
    const py = spawnSync("python3", ["-S", ORCH_PY, "select", ...args], {
      cwd: box.env.cwd,
      env: { ...box.env.env, _AO_HANDED_OFF: "1" },
      encoding: "utf8",
    });
    assert.equal(py.status, 1, `expected Python to refuse duplicate run_id with exit 1`);
    if (other.kind === "handled") {
      assert.equal(other.exitCode, py.status);
      assert.equal(other.stdout, py.stdout);
    } else {
      assert.equal(other.kind, "defer");
    }
    assert.equal(
      readLedgerRows(box.ledger).filter((r) => r["event"] === "select-receipt").length,
      1,
    );
  } finally {
    holder.kill();
    for (const c of children) c.kill();
    box.cleanup();
  }
});

await test("relevant review-cap row for the same PR appended between outside-lock read and lock fails closed", async () => {
  const box = createSandbox();
  const holder = await holdReviewsLock(box.ledger);
  let child: SelectChild | undefined;
  try {
    child = spawnSelect([...BASE_ARGS, "--ref", "#101", "--run-id", "auto"], box.env);
    await child.waitBeforeLock(0);

    // Append a review-cap row for the same PR (#101 in orchard) while holding reviews.lock.sqlite.
    await holder.append({
      event: "review-cap",
      repo: "orchard",
      ref: "#101",
      recorded_at: "2026-12-25T10:00:00+00:00",
    });
    await holder.release();

    const res = await child.result;
    // Must fail closed: either exit 3 (cap hold after bounded re-read) or defer without writing.
    if (res.kind === "handled") {
      assert.notEqual(res.exitCode, 0, "must not approve select after review-cap was appended");
    } else {
      assert.equal(res.kind, "defer");
    }
    const receipts = readLedgerRows(box.ledger).filter((r) => r["event"] === "select-receipt");
    assert.equal(receipts.length, 0, "must not append a select-receipt when review-cap intervened");
  } finally {
    holder.kill();
    child?.kill();
    box.cleanup();
  }
});

await test("unrelated PR and unrelated repo rows appended between outside-lock read and lock are still answered natively", async () => {
  const box = createSandbox();
  const holder = await holdReviewsLock(box.ledger);
  let child: SelectChild | undefined;
  try {
    child = spawnSelect([...BASE_ARGS, "--ref", "#101", "--run-id", "auto"], box.env);
    await child.waitBeforeLock(0);

    // Append unrelated PR in same repo AND unrelated repo while holding reviews.lock.sqlite.
    await holder.append({
      event: "review-round",
      repo: "orchard",
      ref: "#202",
      recorded_at: "2026-12-25T10:00:00+00:00",
    });
    await holder.append({
      event: "select-receipt",
      repo: "other-repo",
      ref: "#303",
      run_id: "unrelated-run-1",
      recorded_at: "2026-12-25T10:00:01+00:00",
    });
    await holder.release();

    const res = await child.result;
    assert.equal(
      res.kind,
      "handled",
      `expected engine to answer natively despite unrelated tail rows, got ${res.kind === "defer" ? `defer(${res.reason})` : res.kind}`,
    );
    assert.equal(res.exitCode, 0);

    const receipts = readLedgerRows(box.ledger).filter(
      (r) => r["event"] === "select-receipt" && r["repo"] === "orchard" && r["ref"] === "#101",
    );
    assert.equal(receipts.length, 1, "expected select-receipt for #101 to be appended");
  } finally {
    holder.kill();
    child?.kill();
    box.cleanup();
  }
});

await test("conflict on the re-read is bounded (at most one re-read) and defers printing and writing nothing", async () => {
  const box = createSandbox();
  const holder = await holdReviewsLock(box.ledger);
  let holder2: LockHolder | undefined;
  let child: SelectChild | undefined;
  const pull = "github.com/acme/orchard#7";
  const round = (n: number) => ({
    event: "review-round",
    ts: `2026-12-25T10:0${n}:00+00:00`,
    repo: "orchard",
    ref: pull,
    run_id: `race-${n}`,
    ref_identity: {
      version: 1,
      authority: "github.com",
      repo_path: "acme/orchard",
      kind: "pr",
      item_id: "7",
      proof: { fetch: "github.com/acme/orchard" },
    },
    round: n + 1,
    outcome: "findings",
  });
  try {
    child = spawnSelect([...BASE_ARGS, "--ref", pull, "--run-id", "auto"], box.env, { gate: true });
    await child.waitBeforeLock(0);
    // First conflict before attempt 0 acquires lock.
    await holder.append(round(0));
    await holder.release();
    child.proceed();

    // Child reloads and signals BEFORE_LOCK:<attempt> before acquiring the lock again.
    for (const attempt of [1, 2]) {
      await child.waitBeforeLock(attempt);
      holder2 = await holdReviewsLock(box.ledger);
      await holder2.append(round(attempt));
      await holder2.release();
      child.proceed();
    }

    const res = await child.result;
    assert.equal(
      res.kind,
      "defer",
      `expected bounded re-read conflict to defer cleanly, got ${JSON.stringify(res)}`,
    );
    const receipts = readLedgerRows(box.ledger).filter((r) => r["event"] === "select-receipt");
    assert.equal(receipts.length, 0, "deferred select must write no select-receipt");
  } finally {
    holder.kill();
    holder2?.kill();
    child?.kill();
    box.cleanup();
  }
});
