import assert from "node:assert/strict";
import { type ChildProcess, spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { holdLockDb } from "../commands/shared/lock-db.ts";
import { signalGroup } from "../lifecycle-supervisor.ts";
import { argv, RIVAL, twins } from "./direct-final-harness.process.test.ts";
import { python, requireFreshKeys, stateOf } from "./direct-final-sandbox.fixture.ts";
import { root, type Sandbox } from "./verdict-harness.process.test.ts";

// Real two-process races for one final-review slot on the direct observation route (B11a, #3495).
// Each contender is its own process group: the native engine (falling back to orch.py when it
// defers) or orch.py alone. While this process holds the reviews lock, each contender reports on
// fd 3 that it has read the free slot and is asking for the lock; only then is the lock released. The
// engine also reports that it got inside, so a defer before the lock fails the race.
// Exactly one claims the slot, by the backend the contender reports; the race leaves the files,
// and each side the output, that `orch.py` gives the same two calls in the winner's order.

const entry = new URL("./entry.ts", import.meta.url).href;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const DEADLINE_MS = 120_000;
const GRACE_MS = 5_000;
// How the engine defers a claim it lost, once inside its lock.
const LOST = 'python-fallback "review history"';

// The engine's `dispatch-check` with a ready signal once it finds the lock busy; a defer runs orch.py, as the
// launcher does.
const engineDriver = `
import { writeSync } from "node:fs";
import { spawnSync } from "node:child_process";
const [entry, orch, repoRoot, json] = process.argv.slice(1);
const args = JSON.parse(json);
const { runDispatchCheck } = await import(entry);
const tell = (line) => writeSync(3, line + "\\n");
let armed = false;
const env = { cwd: process.cwd(), repoRoot, env: process.env, assetsPath: process.env.AGENT_ORCHESTRATION_ASSETS };
const result = runDispatchCheck(args, env, {
  beforeLock() {
    if (armed) return;
    armed = true;
    // The journal check follows this hook; the first sleep after it is the retry of a lock found
    // busy, so the check has passed.
    const wait = Atomics.wait;
    Atomics.wait = (...inner) => {
      Atomics.wait = wait;
      tell("ready");
      return wait(...inner);
    };
  },
  insideLock() {
    tell("locked");
  },
});
if (result.status === "defer") {
  tell("backend python-fallback " + JSON.stringify(result.reason ?? ""));
  const python = spawnSync("python3", [orch, "dispatch-check", ...args], { stdio: ["ignore", "inherit", "inherit"] });
  process.exitCode = python.status ?? 1;
} else {
  tell("backend native");
  process.stdout.write(result.stdout);
  process.stderr.write(result.stderr);
  process.exitCode = result.exitCode;
}
`;

// orch.py's `dispatch-check` with a ready signal when it first asks for the reviews lock.
const pythonDriver = `
import json, os, sys
from pathlib import Path
cli, args = sys.argv[1:]
sys.path.insert(0, str(Path(cli).parent))
import orch
lock = orch._reviews_lock
told = []
def signalled(*a, **k):
    if not told:
        told.append(True)
        os.write(3, b"ready\\n")
    return lock(*a, **k)
orch._reviews_lock = signalled
os.write(3, b"backend python\\n")
sys.exit(orch.main(["dispatch-check", *json.loads(args)]))
`;

type Side = "engine" | "python";
type Exit = {
  code: number | null;
  stdout: string;
  stderr: string;
  backend: string;
  /** The engine ran inside its lock. */
  locked: boolean;
};
type Contender = {
  child: ChildProcess;
  watchdog: ChildProcess | undefined;
  ready: Promise<void>;
  exit: Promise<Exit>;
};

/** Kills group `$1` once this process's end of stdin closes, however this process dies. It leads
 * its own group, so a runner killing the test's group leaves it to act. */
function watch(child: ChildProcess): ChildProcess | undefined {
  if (child.pid === undefined) return undefined;
  // dash's kill takes no "--" before a negative group.
  const script = 'read -r _ || :; kill -9 "-$1" 2>/dev/null';
  return spawn("sh", ["-c", script, "sh", String(child.pid)], {
    stdio: ["pipe", "ignore", "ignore"],
    detached: true,
  });
}

/** Children whose `close` fired: their group's pipes are all shut. */
const shut = new WeakSet<ChildProcess>();

/** Kills the contender's group until `close`: a grandchild can hold the pipes past its leader. */
function killGroup(child: ChildProcess): void {
  if (child.pid !== undefined && !shut.has(child)) signalGroup(child.pid, "SIGKILL");
}

/** Rejects once `ms` pass, killing the contender's process group first. */
function deadline(child: ChildProcess, ms: number, what: string): Promise<never> {
  return new Promise((_, reject) => {
    const signal = AbortSignal.timeout(ms);
    signal.addEventListener("abort", () => {
      killGroup(child);
      reject(new Error(`${what} within ${ms} ms`));
    });
  });
}

function start(side: Side, box: Sandbox, args: string[]): Contender {
  const [file, lead] =
    side === "engine"
      ? [process.execPath, ["--input-type=module", "-e", engineDriver, entry, orch, box.work]]
      : ["python3", ["-c", pythonDriver, orch]];
  const child = spawn(file, [...lead, JSON.stringify(args)], {
    cwd: box.cwd,
    env: box.env,
    stdio: ["ignore", "pipe", "pipe", "pipe"],
    detached: true,
  });
  const watchdog = watch(child);
  const out = { stdout: "", stderr: "", signals: "" };
  child.stdout?.on("data", (chunk: Buffer) => (out.stdout += chunk.toString("utf8")));
  child.stderr?.on("data", (chunk: Buffer) => (out.stderr += chunk.toString("utf8")));
  const closed = new Promise<Exit>((resolve) =>
    child.on("close", (code) => {
      shut.add(child);
      // The group is gone, so its number may be reused: stop the watchdog before it acts.
      watchdog?.kill("SIGKILL");
      const named = out.signals.split("\n").find((line) => line.startsWith("backend "));
      const backend = named?.slice("backend ".length) ?? "none";
      const locked = out.signals.includes("locked\n");
      resolve({ code, stdout: out.stdout, stderr: out.stderr, backend, locked });
    }),
  );
  const ready = new Promise<void>((resolve, reject) => {
    child.stdio[3]?.on("data", (chunk: Buffer) => {
      out.signals += chunk.toString("utf8");
      if (out.signals.includes("ready\n")) resolve();
    });
    void closed.then((exit) =>
      reject(new Error(`${side} exited before its lock: ${JSON.stringify(exit)}`)),
    );
  });
  const ends = deadline(child, DEADLINE_MS, `${side} did not finish`);
  const exit = Promise.race([closed, ends]);
  ends.catch(() => undefined);
  return { child, watchdog, ready: Promise.race([ready, ends]), exit };
}

const rows = (box: Sandbox) =>
  readFileSync(join(box.home, "ledger.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

/** Holds the reviews lock until every contender has read the free slot and is asking for it. */
async function contend(box: Sandbox, sides: readonly Side[], calls: string[][]): Promise<Exit[]> {
  const held = holdLockDb(join(box.home, "ledger.jsonl.reviews.lock.sqlite"));
  const contenders = sides.map((side, at) => start(side, box, calls[at] ?? []));
  try {
    try {
      await Promise.all(contenders.map((one) => one.ready));
    } finally {
      held.release();
    }
    return await Promise.all(contenders.map((one) => one.exit));
  } finally {
    for (const one of contenders) killGroup(one.child);
    await Promise.race([
      Promise.allSettled(contenders.map((one) => one.exit)),
      new Promise((resolve) => AbortSignal.timeout(GRACE_MS).addEventListener("abort", resolve)),
    ]);
    for (const one of contenders) {
      for (const stream of one.child.stdio) stream?.destroy();
      one.watchdog?.stdin?.end();
    }
  }
}

/** The backend each side must report: the engine claims natively inside its lock and, losing,
 * defers to Python after finding the claim there. */
function requireBackends(sides: readonly Side[], exits: Exit[], winner: number): void {
  for (const [at, side] of sides.entries()) {
    const backend = exits[at]?.backend ?? "none";
    if (side === "python") assert.equal(backend, "python", "orch.py contender");
    else {
      assert.equal(exits[at]?.locked, true, `the engine never reached its lock: ${backend}`);
      assert.equal(backend, at === winner ? "native" : LOST, "the engine's backend");
    }
  }
}

async function race(sides: [Side, Side]): Promise<void> {
  await twins({ name: "race" }, async (box, serial) => {
    const runs = ["run-1", RIVAL];
    const calls = runs.map((run) => argv({ "--worker-run": run }));
    const initial = readFileSync(join(box.home, "ledger.jsonl"), "utf8");
    const exits = await contend(box, sides, calls);
    for (const exit of exits) assert.notEqual(exit.code, null, JSON.stringify(exit));
    const claims = rows(box).filter((row) => row.event === "review-cap" && "worker_run" in row);
    assert.equal(claims.length, 1, JSON.stringify({ exits, claims }));
    const winner = runs.indexOf(String(claims[0]?.worker_run));
    assert.ok(winner >= 0);
    requireBackends(sides, exits, winner);
    const order = [winner, 1 - winner];
    const expected = order.map((at) => python(serial, calls[at] ?? []));
    const printed = (text: string) =>
      text.replaceAll(join(serial.home, ".."), join(box.home, ".."));
    for (const [step, at] of order.entries()) {
      const want = expected[step];
      const got = exits[at];
      assert.ok(want !== undefined && got !== undefined);
      assert.deepEqual(
        { code: got.code, stdout: got.stdout, stderr: got.stderr },
        { code: want.status, stdout: printed(want.stdout), stderr: want.stderr },
        `${sides[at]} ${step === 0 ? "winner" : "loser"}`,
      );
    }
    assert.equal(expected[0]?.status, 0);
    assert.notEqual(expected[1]?.status, 0);
    assert.equal(rows(box).filter((row) => row.event === "dispatch-check").length, 1);
    requireFreshKeys(initial, box, "race");
    assert.deepEqual(stateOf(box), stateOf(serial));
  });
}

void test("engine started first races Python for the slot", () => race(["engine", "python"]));
void test("Python started first races the engine for the slot", () => race(["python", "engine"]));
void test("two engines race for the slot", () => race(["engine", "engine"]));
