import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { checkStdinFlow } from "./stdin-flow-cases.ts";

const handover = new URL("../../src/stdin-handover.ts", import.meta.url).href;

void test("Node gives a child all of its input, and closes standard input once", () => {
  checkStdinFlow([process.execPath, join(import.meta.dirname, "stdin-flow-native-probe.ts")]);
});

// Every order of the events that end the feed, on a child whose pipe is full: a real pipe gives only
// the orders its timing allows.
const ORDERS = `import { EventEmitter } from "node:events";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
const real = fs.closeSync;
const closed = [];
fs.closeSync = (fd) => { closed.push(fd); real(fd); };
syncBuiltinESMExports();
const h = await import(${JSON.stringify(handover)});
const turn = () => new Promise((done) => setTimeout(done, 15));
const events = {
  drain: (child) => child.stdin.emit("drain"),
  error: (child) => child.stdin.emit("error", new Error("write EPIPE")),
  exit: (child) => child.emit("exit", 0, null),
  failed: (child) => child.emit("error", new Error("spawn")),
};
const orders = (names) => names.length === 0 ? [[]]
  : names.flatMap((name) => orders(names.filter((other) => other !== name)).map((rest) => [name, ...rest]));
let runs = 0;
for (const order of orders(Object.keys(events)))
  for (const paced of [false, true]) {
    closed.length = 0;
    h.readStdin(0);
    const child = new EventEmitter();
    const calls = [];
    child.stdin = Object.assign(new EventEmitter(), {
      write: () => { calls.push(closed.length === 0 ? "write" : "late write"); return false; },
      end: () => calls.push("end"),
    });
    h.feedStdin(child);
    for (const name of order) {
      events[name](child);
      if (name !== "drain" && closed.length !== 1) throw new Error(order + ": open after " + name);
      if (paced) await turn();
    }
    await turn();
    h.resetStdinHandover();
    if (closed.length !== 1) throw new Error(order + ": closed " + closed);
    if (calls.includes("late write")) throw new Error(order + ": wrote after the close");
    if (calls.filter((call) => call === "end").length > 1) throw new Error(order + ": ended twice");
    runs += 1;
  }
console.log(runs);`;

void test(
  "drain, error, exit and a failed start close standard input once in any order",
  { skip: process.platform !== "linux" && "stdin is reopened only on Linux" },
  () => {
    const done = spawnSync(
      "sh",
      // The writer outlives the feeds, so that standard input never ends.
      [
        "-c",
        'head -c 60000000 /dev/zero | "$0" --input-type=module --eval "$1"',
        process.execPath,
        ORDERS,
      ],
      { encoding: "utf8", timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    assert.deepEqual([done.status, done.stdout, done.stderr], [0, "48\n", ""]);
  },
);
