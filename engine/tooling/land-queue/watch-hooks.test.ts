import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import {
  addWatch,
  endWatch,
  readRecords,
  removeWatch,
  tryLock,
} from "../../src/queue-watch/store.ts";
import { runCli } from "./cli.ts";
import { HEAD, OLD, pull, setup, unqueued } from "./wait-fixture.ts";
import { watchHome } from "./watch-fixture.ts";

const moved = { head: { sha: OLD, ref: "feature", repo: { full_name: "o/r" } } };
const closed = { state: "closed" };

function waitFixture(t: TestContext) {
  const { env, dir } = watchHome(t, "running");
  const record = () => readRecords(dir)[0]?.record;
  const exitDir = join(dir, "wait-exited");
  const exits = () => (existsSync(exitDir) ? readdirSync(exitDir) : []);
  const add = (head = HEAD, thread = env.T3CODE_THREAD_ID) =>
    addWatch(dir, { repo: "o/r", pr: 5, head, thread, labels: ["land"], inspect: "" }, Date.now());
  const wait = async (
    states: (() => Record<string, unknown>)[],
    args: string[] = [],
    onSleep: () => void = () => {},
    onOut: () => void = () => {},
  ) => {
    let reads = 0;
    const { github } = setup((path) =>
      path.startsWith("/pulls/") ? pull(5, states[reads++]?.() ?? assert.fail("extra poll")) : [],
    );
    const lines: string[] = [];
    let now = 0;
    const deps = {
      env,
      github,
      repo: "o/r",
      graceMs: 0,
      now: () => now,
      sleep: (ms: number) => {
        now += ms;
        onSleep();
        return Promise.resolve();
      },
      out: (line: string) => {
        onOut();
        lines.push(line);
      },
    };
    const code = await runCli(["wait", "5", "--json", ...args], deps);
    assert.equal(lines.length, 1);
    return { code, result: JSON.parse(lines[0] ?? "") as { outcome: string } };
  };
  return { dir, env, record, exits, add, wait };
}

void test("wait registers only the head confirmed after the grace read", async (t) => {
  const f = waitFixture(t);
  assert.equal(
    (await f.wait([() => ({ ...moved, ...unqueued }), () => ({}), () => closed])).code,
    5,
  );
  const watch = f.record()?.watch;
  assert.equal(watch?.head, HEAD);
  assert.equal(watch.thread, "thread-a");
  assert.deepEqual(f.exits(), [`${watch.id}.closed.json`]);
});

void test("wait skips a foreign watch and a stale explicit head", async (t) => {
  const f = waitFixture(t);
  const before = f.add(HEAD, "thread-b");
  assert.equal((await f.wait([() => ({})], ["--head", OLD])).code, 3);
  assert.equal((await f.wait([() => ({}), () => closed])).code, 5);
  assert.deepEqual(f.record()?.watch, before);
  assert.deepEqual(f.exits(), []);
});

void test("wait retries only on the next confirmed check, without sleeping for state.lock", async (t) => {
  const f = waitFixture(t);
  const release = tryLock(join(f.dir, "state.lock"), 0);
  assert.ok(release);
  let sleeps = 0;
  assert.equal(
    (
      await f.wait([() => ({}), () => ({}), () => closed], [], () => {
        if (++sleeps === 1) release();
      })
    ).code,
    5,
  );
  assert.equal(f.record()?.watch?.head, HEAD);
});

void test("wait records an observed watch that became pending, leaving the notice intact", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  const end = () => {
    assert.equal(endWatch(f.dir, watch, { outcome: "closed", url: "" }, Date.now()), true);
    return closed;
  };
  assert.equal((await f.wait([() => ({}), end])).code, 5);
  assert.equal(f.record()?.watch, null);
  assert.deepEqual(
    f.record()?.pending.map(({ id }) => id),
    [watch.id],
  );
  const name = `${watch.id}.closed.json`;
  assert.deepEqual(f.exits(), [name]);
  const receipt = readFileSync(join(f.dir, "wait-exited", name), "utf8");
  assert.ok(receipt.includes(watch.id) && receipt.includes(watch.head ?? "!"));
  assert.ok(!receipt.includes(f.env.GH_TOKEN));
});

void test("a replacement at the same head receives no exit receipt for the old watch", async (t) => {
  const f = waitFixture(t);
  const initial = f.add();
  assert.equal(
    (
      await f.wait([
        () => ({}),
        () => {
          f.add();
          return closed;
        },
      ])
    ).code,
    5,
  );
  assert.notEqual(f.record()?.watch?.id, initial.id);
  assert.deepEqual(f.exits(), []);
});

void test("timeout and failed receipt writes preserve the watch and wait JSON", async (t) => {
  const f = waitFixture(t);
  assert.equal((await f.wait([() => ({})], ["--timeout", "1"])).code, 8);
  assert.deepEqual(f.exits(), []);
  const before = f.record();
  writeFileSync(join(f.dir, "wait-exited"), "unwritable receipt folder");
  const warnings = t.mock.method(console, "error", () => {});
  assert.equal((await f.wait([() => ({}), () => closed])).result.outcome, "closed");
  assert.deepEqual(f.record(), before);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /queue-watch.*action:/u);
});

void test("an unreadable PR record leaves the wait result and state intact", async (t) => {
  const f = waitFixture(t);
  const path = join(f.dir, "watches", "o~r~5.json");
  mkdirSync(path);
  const warnings = t.mock.method(console, "error", () => {});
  assert.equal((await f.wait([() => ({}), () => closed])).code, 5);
  assert.deepEqual(f.exits(), []);
  assert.match(String(warnings.mock.calls[0]?.arguments[0]), /queue-watch.*action:/u);
});

void test("an interruption while emitting the terminal result leaves no exit receipt", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  const finish = () => {
    endWatch(f.dir, watch, { outcome: "closed", url: "" }, Date.now());
    return closed;
  };
  await assert.rejects(
    f.wait([() => ({}), finish], [], undefined, () => {
      assert.deepEqual(f.exits(), []);
      assert.deepEqual(
        f.record()?.pending.map(({ id }) => id),
        [watch.id],
      );
      throw new Error("output interrupted");
    }),
    /output interrupted/u,
  );
  assert.deepEqual(f.exits(), []);
});

void test("a terminal first poll records the pending outcome after output", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  assert.ok(endWatch(f.dir, watch, { outcome: "closed", url: "" }, Date.now()));
  const before = f.record();
  assert.equal(
    (await f.wait([() => closed], [], undefined, () => assert.deepEqual(f.exits(), []))).code,
    5,
  );
  assert.deepEqual(f.record(), before);
  assert.deepEqual(f.exits(), [`${watch.id}.closed.json`]);
  const receipt = JSON.parse(
    readFileSync(join(f.dir, "wait-exited", `${watch.id}.closed.json`), "utf8"),
  ) as { outcome: unknown };
  assert.equal(receipt.outcome, "closed");
});

void test("a terminal first poll pins the active watch before output or a daemon end", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  assert.equal(
    (
      await f.wait([() => closed], [], undefined, () => {
        assert.deepEqual(f.exits(), []);
        assert.ok(endWatch(f.dir, watch, { outcome: "closed", url: "" }, Date.now()));
      })
    ).code,
    5,
  );
  assert.deepEqual(f.exits(), [`${watch.id}.closed.json`]);
  assert.deepEqual(
    f.record()?.pending.map(({ id }) => id),
    [watch.id],
  );
});

void test("a terminal first poll cannot claim a watch replaced during the read", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  assert.equal(
    (
      await f.wait([
        () => {
          f.add();
          return closed;
        },
      ])
    ).code,
    5,
  );
  assert.notEqual(f.record()?.watch?.id, watch.id);
  assert.deepEqual(f.exits(), []);
});

void test("a receipt for close cannot cover a pending departure", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  assert.equal(
    (
      await f.wait([
        () => ({}),
        () => {
          assert.ok(endWatch(f.dir, watch, { outcome: "dequeued", url: "" }, Date.now()));
          return closed;
        },
      ])
    ).code,
    5,
  );
  assert.deepEqual(f.exits(), []);
  assert.deepEqual(
    f.record()?.pending.map(({ id }) => id),
    [watch.id],
  );
});

void test("same-head requeue keeps the earlier departure and receipts only the new watch", async (t) => {
  const f = waitFixture(t);
  const first = f.add();
  const sleeps = () => {
    if (f.record()?.watch?.id === first.id)
      assert.ok(endWatch(f.dir, first, { outcome: "dequeued", url: "" }, Date.now()));
    assert.deepEqual(
      f.record()?.pending.map(({ id }) => id),
      [first.id],
    );
    assert.deepEqual(f.exits(), []);
  };
  assert.equal((await f.wait([() => ({}), () => ({}), () => closed], [], sleeps)).code, 5);
  const requeued = f.record()?.watch;
  assert.equal(requeued?.head, HEAD);
  assert.notEqual(requeued.id, first.id);
  assert.deepEqual(f.exits(), [`${requeued.id}.closed.json`]);
  assert.deepEqual(
    f.record()?.pending.map(({ id }) => id),
    [first.id],
  );
});

void test("a same-head poll respects an explicit cancellation", async (t) => {
  const f = waitFixture(t);
  let cancelled = false;
  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    assert.ok(removeWatch(f.dir, "o/r", 5, Date.now()));
  };
  assert.equal((await f.wait([() => ({}), () => ({}), () => closed], [], cancel)).code, 5);
  assert.equal(f.record(), undefined);
  assert.deepEqual(f.exits(), []);
});

void test("receipts for different outcomes of the same active watch coexist", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  assert.equal((await f.wait([() => unqueued, () => unqueued])).code, 4);
  assert.equal((await f.wait([() => closed])).code, 5);
  assert.deepEqual(f.exits().sort(), [`${watch.id}.closed.json`, `${watch.id}.dequeued.json`]);
  assert.deepEqual(f.record()?.watch, watch);
});

for (const route of ["busy", "closed before queued reply"] as const) {
  void test(`an intervening ${route} poll preserves the identity for close`, async (t) => {
    const f = waitFixture(t);
    const watch = f.add();
    let release: (() => void) | undefined;
    t.after(() => release?.());
    const end = () => assert.ok(endWatch(f.dir, watch, { outcome: "closed", url: "" }, Date.now()));
    const intervening = () => {
      if (route === "busy") {
        release = tryLock(join(f.dir, "state.lock"), 0);
        assert.ok(release);
      } else {
        end();
      }
      return {};
    };
    const terminal = () => {
      if (release !== undefined) {
        release();
        release = undefined;
        end();
      }
      return closed;
    };
    assert.equal((await f.wait([() => ({}), intervening, terminal])).code, 5);
    assert.deepEqual(
      f.record()?.pending.map(({ id }) => id),
      [watch.id],
    );
    assert.deepEqual(f.exits(), [`${watch.id}.closed.json`]);
  });
}

void test("an intervening busy requeue cannot receipt an earlier departure", async (t) => {
  const f = waitFixture(t);
  const watch = f.add();
  let release: (() => void) | undefined;
  t.after(() => release?.());
  const requeue = () => {
    assert.ok(endWatch(f.dir, watch, { outcome: "dequeued", url: "" }, Date.now()));
    release = tryLock(join(f.dir, "state.lock"), 0);
    assert.ok(release);
    return {};
  };
  const departure = () => {
    release?.();
    release = undefined;
    return unqueued;
  };
  assert.equal((await f.wait([() => ({}), requeue, departure, () => unqueued])).code, 4);
  assert.deepEqual(
    f.record()?.pending.map(({ id }) => id),
    [watch.id],
  );
  assert.deepEqual(f.exits(), []);
});
