import assert from "node:assert/strict";
import { once } from "node:events";
import { cpSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { isDeepStrictEqual } from "node:util";

import {
  PROCESS_HANG_TIMEOUT_MS,
  execFileSync,
  spawn,
  spawnSync,
} from "../../tooling/process-timeout.fixture.ts";
import * as store from "./store.ts";
import type { Notice, Watch } from "./store.ts";

const HEAD = "a".repeat(40);
const RESULT = { outcome: "closed", url: "" };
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

type Store = typeof import("./store.ts");
type Pull = NonNullable<ReturnType<Store["readRecords"]>[number]["record"]>;
type Seed = { watch: Watch; notice: Notice; now: number };
/** Every write. Each runs also in another process, from its source: it can use only its arguments. */
const WRITES: Record<string, (store: Store, dir: string, seed: Seed) => unknown> = {
  register: ({ addWatch }, dir, { watch, now }) =>
    addWatch(dir, { ...watch, head: "b".repeat(40) }, now),
  "register another thread": ({ addWatch }, dir, { watch, now }) =>
    addWatch(dir, { ...watch, thread: "t2" }, now),
  adopt: ({ adoptHead }, dir, { watch, now }) => adoptHead(dir, watch, "b".repeat(40), now),
  end: ({ endWatch }, dir, { watch, now }) =>
    endWatch(dir, watch, { outcome: "closed", url: "" }, now),
  cancel: ({ removeWatch }, dir, { now }) => removeWatch(dir, "o/r", 1, now),
  "cancel the whole file": ({ removeWatch }, dir, { now }) => removeWatch(dir, "o/r", 2, now),
  "record a hold": ({ setNoticeHold }, dir, { notice, now }) =>
    setNoticeHold(dir, notice, { action: "hold", reason: "question" }, now),
  "clear a hold": ({ setNoticeHold }, dir, { notice, now }) =>
    setNoticeHold(dir, notice, { action: "send", reason: "unconfirmed" }, now),
  deliver: ({ markDelivered }, dir, { notice, now }) => markDelivered(dir, notice, now),
  expire: ({ tidy }, dir, { now }) => tidy(dir, now + 8 * 86_400_000),
};

/** The records, with a fixed id for a watch that the seed did not have. */
const stateOf = (dir: string, { watch }: Seed): (Pull | undefined)[] =>
  store.readRecords(dir).map(({ record }) => {
    if (record?.watch?.pr === 1 && record.watch.id !== watch.id) record.watch.id = "new";
    return record;
  });

/** Runs a write in a process that is killed before its durable step number `cut`. */
async function runCut(write: string, dir: string, seed: Seed, cut: number) {
  const program = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    let step = 0;
    for (const name of ["fsyncSync", "renameSync", "unlinkSync"]) {
      const real = fs[name];
      fs[name] = (...args) => {
        if (++step === ${cut}) process.kill(process.pid, "SIGKILL");
        return real(...args);
      };
    }
    syncBuiltinESMExports();
    const store = await import(${STORE});
    (${String(WRITES[write])})(store, ${JSON.stringify(dir)}, ${JSON.stringify(seed)});`;
  const run = spawn(process.execPath, ["--input-type=module", "--eval", program], {
    stdio: ["ignore", "ignore", "inherit"],
    timeout: PROCESS_HANG_TIMEOUT_MS,
    killSignal: "SIGTERM",
  });
  const [code, signal] = (await once(run, "exit")) as [number | null, string | null];
  assert.ok(code === 0 || signal === "SIGKILL", `${write}, step ${cut}: ${code} ${signal}`);
  return signal === "SIGKILL";
}

for (const [name, write] of Object.entries(WRITES))
  void test(`${name}: a cut between any two durable steps leaves the old or the new state`, async (t) => {
    const initial = folder(t);
    const now = Date.now();
    const notice = () => {
      store.endWatch(initial, store.addWatch(initial, watchOf(1), now), RESULT, now);
      const [listed] = store.readRecords(initial);
      const last = listed?.record?.pending.at(-1);
      assert.ok(last !== undefined);
      return last;
    };
    store.markDelivered(initial, notice(), now);
    const seed = {
      notice: notice(),
      watch: store.addWatch(initial, { ...watchOf(1), head: null }, now),
      now,
    };
    if (name === "clear a hold") {
      store.setNoticeHold(initial, seed.notice, { action: "hold", reason: "question" }, now);
      const held = store.readRecord(store.recordPath(initial, "o/r", 1))?.pending.at(-1);
      assert.ok(held?.held !== undefined);
      seed.notice = held;
    }
    store.addWatch(initial, watchOf(2), now);
    const copy = () => {
      const dir = folder(t);
      cpSync(initial, dir, { recursive: true });
      return dir;
    };
    const before = stateOf(initial, seed);
    const uncut = copy();
    write(store, uncut, seed);
    const after = stateOf(uncut, seed);
    assert.notDeepEqual(after, before);
    const seen: string[] = [];
    for (let cut = 1; ; cut++) {
      const dir = copy();
      if (!(await runCut(name, dir, seed, cut))) break;
      const state = stateOf(dir, seed);
      const isNew = isDeepStrictEqual(state, after);
      if (!isNew) assert.deepEqual(state, before, `cut ${cut}`);
      seen.push(isNew ? "new" : "old");
      // The lock ended with its holder; the next start clears the leftovers, and a retry gets there.
      store.tidy(dir, now);
      assert.deepEqual(stateOf(dir, seed), state);
      assert.ok(readdirSync(join(dir, "watches")).every((file) => file.endsWith(".json")));
      write(store, dir, seed);
      assert.deepEqual(stateOf(dir, seed), after, `retry after cut ${cut}`);
    }
    // Removal and its sync, or staged sync, rename and sync of the folder.
    assert.deepEqual(
      seen,
      name === "cancel the whole file" ? ["old", "new"] : ["old", "old", "new"],
    );
  });

void test("processes that register and end at once lose no notice", async (t) => {
  const dir = folder(t);
  const program = `
    const { addWatch, endWatch } = await import(${STORE});
    const [dir, thread] = process.argv.slice(1);
    const head = ${JSON.stringify(HEAD)};
    for (let turn = 0; turn < 40; turn++) {
      const watch = addWatch(dir, { repo: "o/r", pr: 1, head, thread, labels: [], inspect: "" }, Date.now());
      if (endWatch(dir, watch, { outcome: "closed", url: "" }, Date.now())) console.log(watch.id);
    }`;
  const ended = await Promise.all(
    ["t1", "t2", "t3"].map(async (thread) => {
      const run = spawn(process.execPath, ["--input-type=module", "--eval", program, dir, thread], {
        stdio: ["ignore", "pipe", "inherit"],
        timeout: PROCESS_HANG_TIMEOUT_MS,
        killSignal: "SIGKILL",
      });
      const exit = once(run, "exit");
      const output = await text(run.stdout);
      assert.deepEqual(await exit, [0, null]);
      return output.split("\n").filter((id) => id !== "");
    }),
  );
  const [found] = store.readRecords(dir);
  // Only the last registration of all is sure to end: another one can replace any earlier one first.
  assert.ok(ended.flat().length > 0);
  assert.deepEqual(found?.record?.pending.map(({ id }) => id).toSorted(), ended.flat().toSorted());
});

void test("a pipe in the place of a record or of the lock fails at once", (t) => {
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
      { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" }, // timeout-contract: refuse an unsafe file promptly
    );
    assert.deepEqual([run.status, run.signal], [2, null], args[0]);
    assert.ok(run.stderr.includes("o~r~1.json (not a regular file); action: "), run.stderr);
  }
  const dir = folder(t);
  const lock = join(dir, "state.lock");
  execFileSync("mkfifo", [lock]);
  assert.throws(
    () => store.addWatch(dir, watchOf(1), Date.now()),
    (error: Error) =>
      error.message.startsWith(`cannot lock ${lock} (`) && error.message.includes("; action: "),
  );
  assert.deepEqual(readdirSync(dir), ["state.lock"]);
});
