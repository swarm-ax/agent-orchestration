// A recorded turn on a real ledger: the lock order (the reviews lock first, the ledger's writers' lock
// only around the write), the admission hold before the write, and the deferrals that leave the
// ledger as it was.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import {
  closeSync,
  constants,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, test } from "node:test";

import { tryLockDb } from "../shared/lock-db.ts";
import { ledgerEntries, recordReview, reviewWriter } from "./entry.ts";
import type { RecordInput, RecordPorts, Row } from "./entry.ts";
import { A, B, capRecorder, recorder } from "./record-harness.process.test.ts";
import type { CapState } from "./record-harness.process.test.ts";
import { Defer } from "./report-text.ts";

const temp = realpathSync(mkdtempSync(join(resolve(tmpdir()), "ao-record-store-")));
after(() => rmSync(temp, { recursive: true, force: true }));
let made = 0;

/** A fresh ledger holding `rows`. */
function ledger(rows: readonly Row[] = []): string {
  const folder = join(temp, `case-${made++}`);
  mkdirSync(folder);
  const path = join(folder, "ledger.jsonl");
  writeFileSync(path, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  return path;
}

const self: Row = { event: "self-review", run_id: "s1", repo: "x", ref: "main", base: A, head: B };
const round: Row = {
  ...self,
  event: "review-round",
  run_id: "r1",
  dirty: false,
  result: "findings",
};
const input = (path: string, record: Row): RecordInput => ({
  path,
  record,
  now: "2026-01-01T12:30:45",
  selfLimit: 2,
  aliases: new Map(),
  options: { max_rounds: 3, on_cap: "final-review", post_cap_fix_review: "never" },
  adjudicate: false,
  coordinates: { base: A, head: B },
});
const writer = (path: string) =>
  reviewWriter(path, new Map(), {
    env: { AO_HOST_ID: "host-1" },
    skillVersion: "1.2.3",
    durable: false,
  });

/** Ports over the real ledger and its writer; `seen` records the order of the steps. */
function ports(path: string, seen: string[], overrides: Partial<RecordPorts> = {}): RecordPorts {
  const calls: unknown[][] = [];
  const state: CapState = {
    rounds: [],
    decision: {},
    final: {},
    snapshots: [],
    policy: null,
    unresolved: false,
    coords: null,
    cycle: "replay refused",
    held: null,
    accept: {},
    rebase: "x",
    selected: true,
    authors: [],
    hygiene: false,
    round_policy: {},
    patch: null,
    diff: null,
    observed: { source: "checkout", supplied: A, target: null },
    compared: { kind: "patch-changed", error: null },
  };
  return {
    locks: {
      lock: (lock, work) => {
        seen.push(`lock ${lock}`);
        try {
          return work();
        } finally {
          seen.push("unlock");
        }
      },
    },
    realpath: (file) => file,
    makedirs: (folder) => mkdirSync(folder, { recursive: true }),
    refresh: () => seen.push("refresh"),
    checkoutIdentity: () => [],
    refRows: () => [],
    entries: () => (
      seen.push("read"),
      ledgerEntries(path, { events: ["review-round", "self-review"], strict: true })
    ),
    shadowMatch: (_row, admitted) => admitted,
    turn: recorder({ checkout: null, context: {}, implementers: [], coverage: true }, calls).hooks,
    cap: capRecorder(state, calls).hooks,
    tail: {
      adjudications: () => [],
      evidence: () => undefined,
      manifest: () => ({}),
      ci: () => ({ failed: [], fixes: [] }),
    },
    redesignRounds: () => [],
    decorate: (row) => (seen.push("decorate"), row),
    admit: () => (seen.push("admit"), undefined),
    write: (row) => (seen.push("write"), writer(path)(row)),
    ...overrides,
  };
}

void test("the reviews lock comes first and only the write takes the ledger's writers' lock", () => {
  const path = ledger();
  const lockDb = `${path}.write.lock.sqlite`;
  const seen: string[] = [];
  const base = ports(path, seen);
  // The turn holds no writers' lock when it takes the reviews lock, so it never waits for the
  // reviews lock while a writer waits for it.
  const free = recordReview(input(path, self), {
    ...base,
    locks: {
      lock: (lock, work) => {
        const probe = tryLockDb(lockDb);
        assert.ok(probe, "the writers' lock is free when the reviews lock is taken");
        probe.release();
        return base.locks.lock(lock, work);
      },
    },
  });
  assert.equal(free.kind, "recorded");
  const steps = ["refresh", "read", "decorate", "admit", "write", "unlock"];
  assert.deepEqual(seen, [`lock ${path}.reviews.lock`, ...steps]);
  const [line] = readFileSync(path, "utf8").split("\n");
  assert.equal((JSON.parse(line ?? "") as Row).host_id, "host-1");
});

// Another process's writer: it opens the FIFO, takes the writers' lock, reports `held`, waits for the
// byte the turn sends when its write starts, then watches the ledger's size for 400 ms and releases.
const HOLDER = `import { openSync, readSync, statSync } from "node:fs";
import { holdLockDb } from ${JSON.stringify(new URL("../shared/lock-db.ts", import.meta.url).href)};
const [lock, ledger, fifo] = process.argv.slice(1);
const signal = openSync(fifo, "r+");
const held = holdLockDb(lock);
process.stdout.write("held\\n");
readSync(signal, Buffer.alloc(1));
const sizes = [];
const pause = new Int32Array(new SharedArrayBuffer(4));
for (let step = 0; step < 40; step++) sizes.push(statSync(ledger).size), Atomics.wait(pause, 0, 0, 10);
held.release();
process.stdout.write(JSON.stringify(sizes) + "\\n");`;

/** One byte to the holder; a holder that is gone fails the open (ENXIO) instead of blocking. */
function signal(fifo: string): void {
  const fd = openSync(fifo, constants.O_WRONLY | constants.O_NONBLOCK);
  try {
    writeSync(fd, "w");
  } finally {
    closeSync(fd);
  }
}

void test("a writer in another process keeps the row off the ledger until it releases its lock", async () => {
  const held = ledger();
  const lock = `${held}.write.lock.sqlite`;
  const fifo = join(dirname(held), "writing");
  execFileSync("mkfifo", [fifo]);
  const holder = spawn(
    process.execPath,
    ["--input-type=module", "-e", HOLDER, "--", lock, held, fifo],
    {
      stdio: ["ignore", "pipe", "inherit"],
    },
  );
  const exited = new Promise((done, fail) => holder.once("error", fail).once("exit", done));
  let out = "";
  await new Promise<void>((ready, fail) => {
    holder.stdout.on("data", (chunk: Buffer) => {
      out += chunk.toString();
      if (out.startsWith("held\n")) ready();
    });
    holder.once("exit", () => fail(new Error(`the holder exited before it held the lock: ${out}`)));
  });
  let inside = false;
  const sent = { byte: false };
  const order: string[] = [];
  try {
    const answer = recordReview(input(held, self), {
      ...ports(held, order),
      locks: {
        lock: (_lock, work) => {
          inside = true;
          try {
            return work();
          } finally {
            inside = false;
          }
        },
      },
      write: (row) => {
        assert.ok(inside, "the write runs inside the reviews lock");
        assert.equal(tryLockDb(lock), undefined, "the other process holds the writers' lock");
        signal(fifo);
        sent.byte = true;
        // The real store's append: it waits for the writers' lock, so no byte lands before release.
        writer(held)(row);
        order.push("write");
      },
    });
    assert.equal(answer.kind, "recorded");
  } finally {
    // Let a holder still waiting for the write go.
    if (!sent.byte && holder.exitCode === null) signal(fifo);
  }
  assert.equal(await exited, 0);
  const sizes = JSON.parse(out.split("\n")[1] ?? "") as number[];
  assert.deepEqual(
    [...new Set(sizes)],
    [0],
    "no byte lands while the other process holds the lock",
  );
  assert.deepEqual(order, ["refresh", "read", "decorate", "admit", "write"]);
  assert.equal(readFileSync(held, "utf8").split("\n").length, 2);
});

void test("an admission hold returns before the write and leaves the ledger as it was", () => {
  const path = ledger([{ ...self, run_id: "s0" }]);
  const before = readFileSync(path, "latin1");
  const seen: string[] = [];
  const answer = recordReview(input(path, self), {
    ...ports(path, seen),
    admit: () => (seen.push("admit"), "hold: the identity snapshot changed; rerun review-round"),
  });
  assert.deepEqual(answer, {
    kind: "invalid",
    message: "hold: the identity snapshot changed; rerun review-round",
  });
  assert.deepEqual(seen.slice(-3), ["decorate", "admit", "unlock"]);
  assert.equal(readFileSync(path, "latin1"), before);
});

void test("a turn the port does not record defers inside the lock and writes nothing", () => {
  const path = ledger([{ ...round, run_id: "r0", result: "findings" }]);
  const before = readFileSync(path, "latin1");
  const adjudicated = () => [{ adjudication_id: "a1" }];
  const cases: [Row, Partial<RecordPorts>, string][] = [
    [{ ...self, _candidate: true }, {}, "a staged self-review"],
    [{ ...self, event: "other" }, {}, "an event other than a review turn"],
    [
      round,
      { tail: { ...ports(path, []).tail, adjudications: adjudicated } },
      "adjudicated rounds need the adjudication records",
    ],
    [{ ...round, note: 0.5 }, {}, "a review row holds a float or an integer past 2**53"],
    [{ ...round, ref: 7 }, {}, "a turn key that is not a string"],
  ];
  for (const [record, overrides, message] of cases) {
    const seen: string[] = [];
    const run = () => recordReview(input(path, record), ports(path, seen, overrides));
    assert.throws(run, (error) => error instanceof Defer && error.message === message, message);
    assert.equal(seen.at(-1), "unlock");
    assert.equal(seen.includes("write"), record.note !== undefined, message);
    assert.equal(readFileSync(path, "latin1"), before);
  }
});

void test("the store's writer defers on storage options, split or ordered ledgers", () => {
  const path = ledger();
  const assets: Parameters<typeof reviewWriter>[1] = new Map([
    ["preferences", new Map([["ledger", new Map()]])],
  ]);
  assert.throws(() => reviewWriter(path, assets, { env: {}, skillVersion: "1.2.3" }), Defer);
  writeFileSync(`${path}.order`, "");
  assert.throws(() => writer(path)({ event: "review-round" }), Defer);
  assert.equal(readFileSync(path, "latin1"), "");
  const host = ledger();
  assert.throws(() => reviewWriter(host, new Map(), { env: {}, skillVersion: "1.2.3" })({}), Defer);
});
