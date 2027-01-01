// A second writer beside `orch.py select --ref --run-id --catalog`, against Python.
// Answered: a change made while the call waits for a lock, and a gate left after its receipt.
// Never: a second receipt of one run ID, or a gate the pick leaves pending.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import {
  boxed,
  catalogOf,
  forge,
  gateIndex,
  index,
  plain,
  rows,
  state,
  twin,
  type Shown,
} from "../../tooling/parity/select-catalog-fixture.ts";
import { jsonLine, type Box } from "../../tooling/parity/select-journal-fixture.ts";
import { gatesLockPath, reviewsLockPath } from "../commands/landing/forge/state-files.ts";
import { holdLockDb, tryLockDb } from "../commands/shared/lock-db.ts";
import { skillFile } from "../skill-dir.ts";

/** Runs one engine as its own process, so that a second writer can hold the locks it needs. */
function launch(b: Box, engine: "native" | "python", args: string[]) {
  const command =
    engine === "native"
      ? [process.execPath, join(import.meta.dirname, "..", "cli.ts")]
      : ["python3", skillFile("scripts/orch.py")];
  const handed = engine === "native" ? { AO_ALLOW_PYTHON: "0" } : { _AO_HANDED_OFF: "1" };
  const [file = "", ...rest] = command;
  const child = spawn(file, [...rest, "select", ...args], {
    cwd: b.work,
    env: { ...b.env.env, ...handed },
  });
  const shown: Shown = { status: null, stdout: "", stderr: "" };
  child.stdout.setEncoding("utf8").on("data", (text: string) => (shown.stdout += text));
  child.stderr.setEncoding("utf8").on("data", (text: string) => (shown.stderr += text));
  return new Promise<Shown>((resolve, reject) => {
    child.on("error", reject);
    child.on("close", (status) => resolve({ ...shown, status }));
  });
}
async function until(ready: () => boolean): Promise<void> {
  for (let tries = 0; !ready(); tries++) {
    assert.ok(tries < 1500, "the call never got there");
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

// The receipt is out, and the gate step waits for the second writer that changes the state.
const afterReceipt: Record<string, (b: Box) => void> = {
  "a gate": () => undefined,
  "a gate and the split layout": (b) => {
    writeFileSync(b.ledger + ".order", "S");
    writeFileSync(b.ledger + ".usage.jsonl", "");
    const text = readFileSync(b.env.assetsPath, "utf8");
    writeFileSync(b.env.assetsPath, text + "preferences:\n  ledger:\n    layout: split\n");
  },
  "a linked index": (b) => {
    // One rename: the index never goes missing under the engine, which checks it before the lock.
    writeFileSync(index(b) + ".real", gateIndex(forge));
    execFileSync("ln", ["-s", index(b) + ".real", index(b) + ".link"]);
    renameSync(index(b) + ".link", index(b));
  },
};
for (const [name, change] of Object.entries(afterReceipt))
  await test(`${name} left by a second writer after the receipt resolves`, async (t) => {
    const first = boxed(t);
    writeFileSync(index(first), gateIndex("item-" + "0".repeat(24)));
    const second = twin(t, first);
    const shown: Shown[] = [];
    for (const [b, engine] of [
      [first, "native"],
      [second, "python"],
    ] as const) {
      const held = holdLockDb(gatesLockPath(index(b)));
      const call = launch(b, engine, plain);
      try {
        await until(() => readFileSync(b.ledger, "utf8").endsWith("\n"));
        writeFileSync(index(b), gateIndex(forge));
        change(b);
      } finally {
        held.release();
      }
      shown.push(await call);
    }
    assert.deepEqual(shown[0], shown[1]);
    assert.equal(shown[0]?.status, 0, shown[0]?.stdout);
    assert.equal(existsSync(index(first)), existsSync(index(second)));
    assert.deepEqual(state(first), state(second));
    assert.equal(rows(first).at(-1)?.["event"], "gate");
  });

// Each engine waits for a lock another call holds while that call changes the state.
const later = () => new Promise<void>((resolve) => setTimeout(resolve, 2500));
/** The call holds the reviews lock, which it takes before it waits for the ledger's. */
const reviewing = (b: Box) =>
  until(() => {
    const free = tryLockDb(reviewsLockPath(b.ledger));
    free?.release();
    return free === undefined;
  });
const whileWaiting: Record<
  string,
  [(b: Box) => string, (b: Box) => Promise<void>, (b: Box) => void, string]
> = {
  "changes the catalog before the reviews lock": [
    (b) => reviewsLockPath(b.ledger),
    later,
    (b) => writeFileSync(join(b.work, "alt.yaml"), catalogOf(1, 66)),
    "action: dispatch codex/engine-b @ high",
  ],
  "uses the run ID before the ledger lock": [
    (b) => b.ledger + ".write.lock.sqlite",
    reviewing,
    (b) => appendFileSync(b.ledger, jsonLine({ event: "select-receipt", run_id: "turn-1" })),
    "this ID already exists in the ledger",
  ],
};
for (const [name, [lock, waiting, change, shows]] of Object.entries(whileWaiting))
  await test(`a second writer that ${name}`, async (t) => {
    const first = boxed(t);
    const second = twin(t, first);
    const shown: Shown[] = [];
    for (const [b, engine] of [
      [first, "native"],
      [second, "python"],
    ] as const) {
      const held = holdLockDb(lock(b));
      const call = launch(b, engine, plain);
      try {
        await waiting(b);
        change(b);
      } finally {
        held.release();
      }
      shown.push(await call);
    }
    assert.deepEqual(shown[0], shown[1]);
    assert.deepEqual(state(first), state(second));
    assert.ok((shown[0]?.stdout ?? "").includes(shows), shown[0]?.stdout);
    assert.equal(rows(first).length, 1);
  });
