import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";

import { addWatch, endWatch, markDelivered, readRecords, tidy } from "./store.ts";

const HEAD = "a".repeat(40);
const DAY = 86_400_000;
const watchOf = (pr: number) => ({
  repo: "o/r",
  pr,
  head: HEAD,
  thread: "t1",
  labels: [],
  inspect: "",
});
const CLI = JSON.stringify(new URL("./cli.ts", import.meta.url).href);
const STORE = JSON.stringify(new URL("./store.ts", import.meta.url).href);

function folder(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

void test("a process killed before the last step of any write leaves the previous state", (t) => {
  const steps: [string, string][] = [
    ["register", `store.addWatch(dir, { ...record.watch, head: "b".repeat(40) })`],
    ["another thread", `store.addWatch(dir, { ...record.watch, thread: "t2" })`],
    ["cancel", `store.removeWatch(dir, "o/r", 1)`],
    ["cancel the whole file", `store.removeWatch(dir, "o/r", 2)`],
    ["end", `store.endWatch(dir, record.watch, { outcome: "closed", url: "" })`],
    ["deliver", `store.markDelivered(dir, record.pending[0])`],
    ["expire", `store.tidy(dir, Date.now() + 8 * ${DAY})`],
  ];
  for (const [name, step] of steps) {
    const dir = folder(t);
    for (const url of ["first", "second"])
      endWatch(dir, addWatch(dir, watchOf(1)), { outcome: "closed", url });
    const [notice] = readRecords(dir)[0]?.record?.pending ?? [];
    assert.ok(notice !== undefined);
    markDelivered(dir, notice);
    addWatch(dir, watchOf(1));
    addWatch(dir, watchOf(2));
    const before = readRecords(dir);
    // The rename, or the removal of a file that ends up empty, is the one step that changes state.
    const program = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const kill = () => process.kill(process.pid, "SIGKILL");
      fs.renameSync = kill;
      fs.unlinkSync = kill;
      syncBuiltinESMExports();
      const store = await import(${STORE});
      const dir = ${JSON.stringify(dir)};
      const [{ record }] = store.readRecords(dir);
      ${step};`;
    const run = spawnSync(process.execPath, ["--input-type=module", "--eval", program], {
      encoding: "utf8",
      timeout: 20_000,
    });
    assert.equal(run.signal, "SIGKILL", `${name}: ${run.stderr}`);
    assert.deepEqual(readRecords(dir), before, name);
    // The lock ended with its holder, and the next start clears what was half written.
    tidy(dir);
    assert.deepEqual(readdirSync(join(dir, "watches")), ["o~r~1.json", "o~r~2.json"], name);
    assert.deepEqual(readRecords(dir), before, name);
  }
});

void test("processes that register and end at once lose no notice", async (t) => {
  const dir = folder(t);
  const program = `
    const { addWatch, endWatch } = await import(${STORE});
    const [dir, thread] = process.argv.slice(1);
    const head = ${JSON.stringify(HEAD)};
    for (let turn = 0; turn < 40; turn++) {
      const watch = addWatch(dir, { repo: "o/r", pr: 1, head, thread, labels: [], inspect: "" });
      if (endWatch(dir, watch, { outcome: "closed", url: "" })) console.log(watch.id);
    }`;
  const ended = await Promise.all(
    ["t1", "t2", "t3"].map(async (thread) => {
      const run = spawn(process.execPath, ["--input-type=module", "--eval", program, dir, thread], {
        stdio: ["ignore", "pipe", "inherit"],
        timeout: 60_000,
        killSignal: "SIGKILL",
      });
      const exit = once(run, "exit");
      const output = await text(run.stdout);
      assert.deepEqual(await exit, [0, null]);
      return output.trim().split("\n");
    }),
  );
  const [found] = readRecords(dir);
  assert.ok(ended.flat().length >= 40);
  assert.deepEqual(found?.record?.pending.map(({ id }) => id).toSorted(), ended.flat().toSorted());
});

void test("a pipe in the place of a record fails at once", (t) => {
  const home = folder(t);
  const watches = join(home, "agent-orchestration", "queue-watch", "watches");
  mkdirSync(watches, { recursive: true });
  execFileSync("mkfifo", [join(watches, "o~r~1.json")]);
  const program = `
    const { runQueueWatch } = await import(${CLI});
    const [home, ...args] = process.argv.slice(1);
    process.exitCode = runQueueWatch(args, { XDG_STATE_HOME: home });`;
  for (const args of [
    ["status"],
    ["remove", "1", "--repo", "o/r"],
    ["add", "1", "--repo", "o/r", "--thread", "t"],
  ]) {
    const run = spawnSync(
      process.execPath,
      ["--input-type=module", "--eval", program, "--", home, ...args],
      { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" },
    );
    assert.deepEqual([run.status, run.signal], [2, null], args[0]);
    assert.ok(run.stderr.includes("o~r~1.json (not a regular file); action: "), run.stderr);
  }
});
