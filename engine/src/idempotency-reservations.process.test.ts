import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";
import { promisify } from "node:util";

import { PROCESS_HANG_TIMEOUT_MS, execFile } from "../tooling/process-timeout.fixture.ts";
import {
  cwd,
  env,
  flags,
  frame,
  ledger,
  nodeArgs,
  read,
  receipt,
  request,
  root,
} from "../tooling/tests/rpc-key-fixture.ts";

// Meet after admission but before creating the store. Widen the gap between
// reading and publishing the reservation, leaving the real flock in place.
const barrier = `
import fs from "node:fs";
const { mkdirSync, renameSync } = fs;
const { STORE, HOME, TARGET } = process.env;
const pause = ms => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
fs.mkdirSync = (path, ...args) => {
  if (path === STORE) {
    fs.writeFileSync(HOME + "/ready-" + process.pid, "");
    const end = Date.now() + 30000;
    while (fs.readdirSync(HOME).filter(name => name.startsWith("ready-")).length < 4) {
      if (Date.now() > end) throw Error("workers did not meet");
      pause(10);
    }
  }
  return mkdirSync(path, ...args);
};
let first = true;
fs.renameSync = (src, dest) => {
  if (first && dest === TARGET) {
    first = false;
    pause(250);
  }
  return renameSync(src, dest);
};
`;

async function reserve(key: string, pipe: boolean) {
  const call = request(
    "log",
    flags.map((arg) => (arg === "item-7" ? key : arg)),
    key,
  );
  const args = nodeArgs();
  args.push(pipe ? "--pipe" : "--durable");
  const child = promisify(execFile)(process.execPath, args, {
    cwd,
    timeout: PROCESS_HANG_TIMEOUT_MS,
    encoding: "utf8",
    env: {
      ...env,
      STORE: root,
      TARGET: receipt(key),
      NODE_OPTIONS: "--import=data:text/javascript," + encodeURIComponent(barrier),
    },
  });
  child.child.stdin?.end(pipe ? "null\t" + JSON.stringify(call) + "\n" : frame(call));
  const { stdout, stderr } = await child;
  assert.equal(stderr, "");
  const reply = JSON.parse(stdout) as { result?: { status: number }; error?: { message: string } };
  if (reply.result?.status === 0) {
    assert.ok(read(ledger).includes('"ref":"' + key + '"'), stdout);
    return true;
  }
  assert.ok(
    (reply.error !== undefined || reply.result?.status === 1) && stdout.includes("retry"),
    stdout,
  );
  return false;
}

for (const expired of [false, true]) {
  for (const shared of [true, false]) {
    const title =
      (shared ? "one key" : "four keys") + (expired ? ", expired results" : ", missing store");
    void test("four RPC and pipe workers reserve " + title, async () => {
      const keys = [0, 1, 2, 3].map((i) => "reserve-" + (shared ? 0 : i));
      const before = read(ledger);
      assert.ok(!fs.existsSync(root));
      if (expired) {
        fs.mkdirSync(root);
        for (const key of new Set(keys)) {
          fs.writeFileSync(
            receipt(key),
            JSON.stringify({
              fingerprint: "old",
              result: { status: 0, stdout: "old", stderr: "" },
            }),
          );
          fs.utimesSync(receipt(key), 1, 1);
        }
      }
      const answers = await Promise.allSettled(keys.map((key, i) => reserve(key, i >= 2)));
      const rows = read(ledger)
        .slice(before.length)
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => (JSON.parse(line) as { ref: string }).ref);
      const successes = answers.map((answer) => {
        if (answer.status === "rejected") throw answer.reason;
        return answer.value;
      });
      assert.ok(successes.some(Boolean));
      const expected = shared ? [keys[0]] : keys.filter((_, i) => successes[i] === true);
      assert.deepEqual(rows.sort(), expected);
    });
  }
}
