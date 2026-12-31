import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { holdLockDb } from "../commands/shared/lock-db.ts";
import { argv, RIVAL, twins } from "./direct-final-harness.process.test.ts";
import { assets, root, type Sandbox } from "./verdict-harness.process.test.ts";

// Real two-process races for one final-review slot on the direct observation route (B11a, #3495):
// engine and Python, or two engines, start while another process holds the reviews lock, so both
// pre-read an unclaimed slot. Exactly one claims it; the race leaves the files, and each side the
// output, that `orch.py` gives the same two calls in the winner's order.

const cli = new URL("../cli.ts", import.meta.url).pathname;
const orch = join(root, "skills/agent-orchestration/scripts/orch.py");
const nativeAssets = assets.replace("preferences:\n", "preferences:\n  runtime:\n    engine: ts\n");
type Side = "engine" | "python";
type Exit = { code: number | null; stdout: string; stderr: string };

function start(side: Side, box: Sandbox, args: string[]): Promise<Exit> {
  const call = ["dispatch-check", ...args];
  const [file, lead] =
    side === "engine" ? [process.execPath, [cli, ...call]] : ["python3", [orch, ...call]];
  const env =
    side === "engine"
      ? { ...box.env, AO_ENGINE: "ts", AO_NO_DAEMON: "1", XDG_STATE_HOME: join(box.home, "state") }
      : box.env;
  return new Promise((resolve) => {
    const child = spawn(file, lead, {
      cwd: box.cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 60_000,
      killSignal: "SIGKILL",
    });
    const out = { stdout: "", stderr: "" };
    child.stdout.on("data", (chunk: Buffer) => (out.stdout += chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => (out.stderr += chunk.toString("utf8")));
    child.on("close", (code) => resolve({ code, ...out }));
  });
}

const rows = (box: Sandbox) =>
  readFileSync(join(box.home, "ledger.jsonl"), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as Record<string, unknown>);

async function race(sides: [Side, Side]): Promise<void> {
  const spec = { name: "race", files: { "assets.yaml": nativeAssets } };
  await twins(spec, async (box, serial) => {
    const runs = ["run-1", RIVAL];
    const calls = runs.map((run) => argv({ "--worker-run": run }));
    const held = holdLockDb(join(box.home, "ledger.jsonl.reviews.lock.sqlite"));
    let pending: Promise<Exit>[];
    try {
      pending = sides.map((side, at) => start(side, box, calls[at] ?? []));
      await new Promise((resolve) => setTimeout(resolve, 300));
    } finally {
      held.release();
    }
    const exits = await Promise.all(pending);
    const claims = rows(box).filter((row) => row.event === "review-cap" && "worker_run" in row);
    assert.equal(claims.length, 1, JSON.stringify({ exits, claims }));
    const winner = runs.indexOf(String(claims[0]?.worker_run));
    assert.ok(winner >= 0);
    const order = [winner, 1 - winner];
    const expected = order.map((at) => serial.python(calls[at] ?? []));
    const printed = (text: string) =>
      text.replaceAll(join(serial.home, ".."), join(box.home, ".."));
    for (const [step, at] of order.entries()) {
      const want = expected[step];
      assert.ok(want !== undefined);
      assert.deepEqual(
        exits[at],
        { code: want.status, stdout: printed(want.stdout), stderr: want.stderr },
        `${sides[at]} ${step === 0 ? "winner" : "loser"}`,
      );
    }
    assert.equal(expected[0]?.status, 0);
    assert.notEqual(expected[1]?.status, 0);
    assert.equal(rows(box).filter((row) => row.event === "dispatch-check").length, 1);
    assert.deepEqual(box.state(), serial.state());
  });
}

void test("engine started first races Python for the slot", () => race(["engine", "python"]));
void test("Python started first races the engine for the slot", () => race(["python", "engine"]));
void test("two engines race for the slot", () => race(["engine", "engine"]));
