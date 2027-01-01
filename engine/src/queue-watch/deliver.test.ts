import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createCheck, requestState } from "./check.ts";
import { createDelivery } from "./deliver.ts";
import type { Reply } from "./github.ts";
import { applyQueueHook } from "./hook-record.ts";
import { addWatch, endWatch, readRecord, recordPath, removeWatch } from "./store.ts";

type Safety = NonNullable<ReturnType<Parameters<typeof createDelivery>[3]>>;

const HEAD = "a".repeat(40);
const START = Date.parse("2026-01-01T00:00:00Z");
const registration = {
  repo: "o/r",
  pr: 1,
  head: HEAD,
  thread: "test-thread",
  labels: ["land"],
  inspect: "orch land-queue inspect 1",
};
const pull = {
  number: 1,
  state: "open",
  merged: false,
  head: { sha: HEAD },
  labels: [],
  html_url: "https://github.com/o/r/pull/1",
  body: "untrusted PR description",
};
const reply = (data: unknown = pull, status = 200): Reply => ({
  status,
  etag: "",
  error: "",
  pauseMs: undefined,
  body: JSON.stringify(data),
});

/*
 * Route                         Answers          Defers unchanged         Never
 * Too young / listener margin   Wait             Pending notice          Send, early external reads
 * Unknown forge or safety       Visible hold     Pending ID              Guess obsolete or heard
 * Late question / push / reopen Hold, then send  Original fact           Treat changed head/state as a later visit
 * Merge / gone                 Drop by ID       Other IDs and watch     Send or record delivery
 * Manual add or wait           Send old notice  New watch               Infer a re-queue
 * Real enqueue hook            Drop stale IDs   Delivered visit history Remove unrelated PRs
 * Exact proof / foreign proof   Record / send    Unrelated facts         Suppress from activity or a different visit
 * Refusal / success             Retry / record   Other notices           Ack before true
 * Record failure in-process    Retry record     Pending until ack       Read forge/safety or send again
 * Restart after acceptance     Same-key repeat  Pending until ack       Resend after recorded ack
 * Removal during forge read    Skip             Replacement ID          Send stale ID or delete replacement
 * One unreadable record         Report problem   Unreadable record       Stop other notices or overwrite corruption
 * Persistent absence           Send unavailable Null head and visit     Include untrusted forge text
 */
function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-queue-delivery-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = START + 60_000;
  const events: string[] = [];
  const messages: string[] = [];
  const f = {
    dir,
    events,
    messages,
    safety: { target: "clear", listener: "none", proof: null } as Safety | null,
    forge: (pr: number) => reply({ ...pull, number: pr }),
    accept: () => true,
    readSafety: (): Safety | null => f.safety,
    time: (value: number) => {
      clock = value;
    },
    register: (changes = {}) => addWatch(dir, { ...registration, ...changes }, START),
    end: (outcome = "dequeued", changes = {}, at = START) => {
      const watch = addWatch(dir, { ...registration, ...changes }, at);
      assert.equal(endWatch(dir, watch, { outcome, url: "" }, at), true);
      return watch;
    },
    record: (pr = 1) => readRecord(recordPath(dir, registration.repo, pr)),
  };
  const evaluator = () =>
    createDelivery(
      dir,
      {
        cancel: () => assert.fail("delivery does not own the transport"),
        get: (path, etag) => {
          assert.equal(etag, "");
          events.push("forge");
          const pr = Number(path.split("/").at(-1));
          assert.equal(path, `/repos/o/r/pulls/${pr}`);
          return Promise.resolve(f.forge(pr));
        },
      },
      () => clock,
      () => {
        events.push("safety");
        return f.readSafety();
      },
      (thread, message) => {
        assert.equal(thread, registration.thread);
        events.push("send");
        messages.push(message);
        return Promise.resolve(f.accept());
      },
    );
  return { ...f, f, run: evaluator(), evaluator };
}

void test("a question opened during the fresh forge observation holds a dequeued or closed notice", async (t) => {
  for (const outcome of ["dequeued", "closed"]) {
    const { f, end, run, record, events } = fixture(t);
    const watch = end(outcome);
    f.forge = () => {
      f.safety = { target: "question", listener: "none", proof: null };
      return reply({ ...pull, head: { sha: "b".repeat(40) } });
    };
    await run();
    assert.deepEqual(events, ["safety", "forge", "safety"]);
    assert.equal(record()?.pending[0]?.held?.reason, "question");
    f.forge = () => reply({ ...pull, head: { sha: "b".repeat(40) } });
    f.safety = { target: "clear", listener: "none", proof: null };
    events.length = 0;
    await run();
    assert.deepEqual(events, ["safety", "forge", "safety", "send"]);
    assert.equal(record()?.delivered[0]?.notice.id, watch.id);
    assert.equal(record()?.delivered[0]?.notice.held, undefined);
  }
});

void test("batch and listener margins, unknown forge and missing safety leave the notice pending", async (t) => {
  const { f, end, run, record, events, time } = fixture(t);
  end();
  time(START + 9999);
  await run();
  assert.equal(events.length, 0);
  time(START + 10_000);
  f.forge = () => reply({}, 500);
  await run();
  assert.equal(record()?.pending[0]?.held?.reason, "forge");
  f.forge = () => reply();
  f.safety = null;
  await run();
  assert.equal(record()?.pending[0]?.held?.reason, "snapshot-unreadable");
  f.safety = { target: "clear", listener: "unknown", proof: null };
  await run();
  assert.equal(record()?.pending[0]?.held, undefined);
  assert.equal(events.includes("send"), false);
  time(START + 45_000);
  await run();
  assert.equal(record()?.pending.length, 0);
});

void test("merged and gone notices drop without an acknowledgement", async (t) => {
  for (const reason of ["merged", "gone"]) {
    const { f, end, run, record, messages } = fixture(t);
    end();
    f.safety = { target: "question", listener: "none", proof: null };
    await run();
    assert.equal(record()?.pending[0]?.held?.reason, "question");
    if (reason === "merged") {
      f.forge = () => reply({ ...pull, merged: true, state: "closed" });
      await run();
      assert.equal(record()?.pending[0]?.held?.reason, "question");
    }
    f.safety = { target: reason === "gone" ? "gone" : "clear", listener: "none", proof: null };
    await run();
    assert.equal(record(), undefined);
    assert.equal(messages.length, 0);
  }
});

void test("manual add and wait registrations do not imply a new queue visit", async (t) => {
  for (const [kind, thread] of [
    ["add", "other-thread"],
    ["add", registration.thread],
    ["wait", "other-thread"],
  ] as const) {
    const { dir, end, run, record, register, messages } = fixture(t);
    const notice = end(kind === "wait" ? "head-changed" : "dequeued");
    const watch =
      kind === "add"
        ? register({ thread })
        : applyQueueHook(
            dir,
            {
              kind,
              wanted: { ...registration, thread, head: "b".repeat(40) },
              previous: null,
            },
            START + 1,
          );
    assert.ok(watch);
    await run();
    assert.equal(messages.length, 1, kind + " " + thread);
    assert.equal(record()?.delivered[0]?.notice.id, notice.id);
    assert.equal(record()?.watch?.id, watch.id);
  }
});

void test("actual re-enqueue removes all pending notices and keeps distinct visits on the same head", async (t) => {
  const { dir, end, run, record, messages } = fixture(t);
  const delivered = end();
  await run();
  assert.equal(messages.length, 1);
  end("dequeued", { thread: "other-thread" });
  end("dequeued", { thread: "third-thread" });
  end("closed", { pr: 2 });
  assert.equal(record()?.pending.length, 2);
  const second = applyQueueHook(dir, { kind: "enqueue", wanted: registration }, START + 1);
  assert.ok(second);
  assert.deepEqual(record()?.pending, []);
  assert.equal(record(2)?.pending.length, 1);
  assert.equal(record()?.delivered[0]?.notice.id, delivered.id);
  assert.equal(endWatch(dir, second, { outcome: "dequeued", url: "" }, START + 2), true);
  await run();
  assert.equal(messages.length, 2);
  assert.deepEqual(
    record()?.delivered.map(({ notice }) => notice.id),
    [delivered.id, second.id],
  );
  assert.notEqual(messages[0], messages[1]);
});

void test("only proof for the exact closed-watch visit suppresses the message", async (t) => {
  for (const exact of [true, false]) {
    const { f, end, run, record, messages } = fixture(t);
    const watch = end("closed", { repo: "O/R" });
    const fact = {
      host: "github.com",
      repo: "o/r",
      pr: watch.pr,
      head: watch.head,
      thread: watch.thread,
      visit: exact ? watch.id : "earlier-visit",
      outcome: "closed" as const,
    };
    f.safety = { target: "clear", listener: "possible", proof: { kind: "delivered", fact } };
    await run();
    assert.equal(messages.length, exact ? 0 : 1);
    assert.equal(record()?.delivered[0]?.notice.id, watch.id);
  }
});

void test("unavailable with null head, refusal and a send-record cut preserve a stable fact key", async (t) => {
  const { f, dir, end, run, evaluator, record, messages } = fixture(t);
  const watch = end("unavailable", { head: null });
  f.forge = () => reply({ message: "untrusted forge text" }, 404);
  f.accept = () => false;
  await run();
  assert.equal(record()?.pending.length, 1);
  assert.equal(record()?.delivered.length, 0);
  f.time(START + 90_000);
  const path = recordPath(dir, watch.repo, watch.pr);
  f.accept = () => {
    renameSync(path, path + ".saved");
    writeFileSync(path, "interrupted");
    return true;
  };
  assert.notEqual((await run()).error, "");
  renameSync(path + ".saved", path);
  assert.equal(record()?.pending.length, 1);
  f.accept = () => true;
  const restarted = evaluator();
  await restarted();
  await restarted();
  assert.equal(messages.length, 3);
  assert.equal(new Set(messages).size, 1);
  const message = messages[0] ?? "";
  assert.ok(message.startsWith("Automatic tool notice. This answers no question."));
  const key = message
    .split("\n")
    .find((line) => line.startsWith("Fact key: "))
    ?.slice(10);
  assert.deepEqual(JSON.parse(key ?? ""), [
    watch.thread,
    "github.com",
    watch.repo,
    watch.pr,
    null,
    watch.id,
    "unavailable",
  ]);
  assert.ok(message.includes("confirm that the watched head is still current"));
  assert.ok(message.includes("https://github.com/o/r/pull/1"));
  assert.ok(message.includes(watch.inspect));
  assert.ok(!message.includes("untrusted"));
  assert.equal(record()?.delivered[0]?.notice.id, watch.id);
});

void test("a removed notice is never sent and an unreadable record does not stop other notices", async (t) => {
  const { f, dir, end, run, record, messages } = fixture(t);
  end();
  const bad = end("closed", { pr: 2 });
  const good = end("closed", { pr: 3 });
  writeFileSync(recordPath(dir, bad.repo, bad.pr), "{");
  f.forge = (pr) => {
    if (pr === 1) {
      removeWatch(dir, "o/r", pr, START);
      end("closed", {}, START + 60_000);
    }
    return reply({ ...pull, number: pr, html_url: "untrusted forge URL" });
  };
  assert.notEqual((await run()).error, "");
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.includes("untrusted"), false);
  assert.equal(record()?.pending[0]?.outcome, "closed");
  assert.equal(record(3)?.delivered[0]?.notice.id, good.id);
});

void test("a drop racing with replacement only removes the observed notice ID", async (t) => {
  const { f, dir, end, run, record, messages, events } = fixture(t);
  end();
  f.readSafety = () => {
    removeWatch(dir, "o/r", 1, START);
    end("closed");
    return { target: "gone", listener: "none", proof: null };
  };
  const pass = run();
  assert.equal(run(), pass);
  assert.equal((await pass).error, "");
  assert.deepEqual(events, ["safety"]);
  assert.equal(record()?.pending[0]?.outcome, "closed");
  assert.equal(record()?.delivered.length, 0);
  assert.equal(messages.length, 0);
});

void test("an accepted batch only retries the failed mark within the same evaluator", async (t) => {
  const { f, dir, end, run, record, messages, events } = fixture(t);
  const watch = end();
  const sibling = end("closed", { pr: 2 });
  const path = recordPath(dir, watch.repo, watch.pr);
  f.accept = () => {
    renameSync(path, path + ".saved");
    writeFileSync(path, "interrupted");
    return true;
  };
  assert.notEqual((await run()).error, "");
  assert.equal(record(2)?.delivered[0]?.notice.id, sibling.id);
  assert.notEqual((await run()).error, "");
  renameSync(path + ".saved", path);
  f.accept = () => assert.fail("the batch was already accepted");
  events.length = 0;
  assert.equal((await run()).error, "");
  assert.deepEqual(events, []);
  assert.equal(messages.length, 1);
  assert.equal(record()?.delivered[0]?.notice.id, watch.id);
});

void test("a refused batch backs off each member while a new notice stays eligible", async (t) => {
  const { f, end, record, run, messages, time } = fixture(t);
  end();
  end("closed", { pr: 2 });
  f.accept = () => false;
  assert.notEqual((await run()).error, "");
  assert.equal(messages.length, 1);
  end("closed", { pr: 3 });
  f.accept = () => true;
  await run();
  assert.equal(messages.length, 2);
  assert.equal(record()?.pending.length, 1);
  assert.equal(record(2)?.pending.length, 1);
  assert.equal(record(3)?.delivered.length, 1);
  time(START + 90_000);
  await run();
  assert.equal(messages.length, 3);
  assert.equal(messages[2], messages[0]);
  assert.equal(record()?.delivered.length, 1);
  assert.equal(record(2)?.delivered.length, 1);
});

// Nine held notices per pass would exhaust the watches' shared hourly budget.
void test("local holds leave the shared forge budget available to watch PRs", async (t) => {
  const { dir, end } = fixture(t);
  for (let pr = 1; pr <= 9; pr++) end("closed", { pr });
  let now = START + 60_000;
  let checks = 0;
  let noticeReads = 0;
  const watched = { ...pull, number: 10 };
  addWatch(dir, { ...registration, pr: 10, labels: [] }, START);
  const github = {
    cancel() {},
    get(path: string) {
      if (path.includes("?state=open")) {
        checks++;
        return Promise.resolve(reply([watched]));
      }
      noticeReads++;
      return Promise.resolve(reply({ ...pull, number: Number(path.split("/").at(-1)) }));
    },
  };
  const reader = requestState(github, () => now);
  const check = createCheck(dir, github, () => now, reader);
  const delivery = createDelivery(
    dir,
    github,
    () => now,
    () => ({ target: "question", listener: "none" }),
    () => Promise.resolve(assert.fail("question is pending")),
    reader,
  );
  const signal = new AbortController().signal;
  for (let i = 0; i < 120; i++) {
    await check(signal);
    await delivery();
    now += 29_000;
  }
  assert.equal(checks, 120);
  assert.equal(noticeReads, 0);
});

void test("unknown forge backs off without suppressing the local question check", async (t) => {
  const { f, end, run, events, record, time } = fixture(t);
  end();
  f.forge = () => reply({}, 500);
  await run();
  assert.equal(record()?.pending[0]?.held?.reason, "forge");
  events.length = 0;
  f.safety = { target: "question", listener: "none", proof: null };
  await run();
  assert.deepEqual(events, ["safety"]);
  assert.equal(record()?.pending[0]?.held?.reason, "question");
  f.safety = { target: "clear", listener: "none", proof: null };
  f.forge = () => reply();
  await run();
  assert.deepEqual(events, ["safety", "safety"]);
  time(START + 90_000);
  await run();
  assert.equal(record()?.delivered.length, 1);
});

void test("one thread receives one notice with both fact keys and each ID is recorded", async (t) => {
  const { end, run, record, messages } = fixture(t);
  const watches = [end(), end("closed", { pr: 2 })];
  assert.equal((await run()).error, "");
  assert.equal(messages.length, 1);
  const lines = messages[0]?.split("\n") ?? [];
  assert.deepEqual(
    lines.filter((line) => line === "Automatic tool notice. This answers no question."),
    ["Automatic tool notice. This answers no question."],
  );
  const keys = lines.filter((line) => line.startsWith("Fact key: "));
  assert.equal(keys.length, 2);
  for (const watch of watches) {
    assert.ok(keys.some((key) => key.includes(watch.id)));
    assert.equal(record(watch.pr)?.pending.length, 0);
    assert.equal(record(watch.pr)?.delivered[0]?.notice.id, watch.id);
  }
});

void test("a notice that is still within its batching margin stays pending", async (t) => {
  const { end, run, record, messages } = fixture(t);
  const ready = end();
  const young = end("closed", { pr: 2 }, START + 55_000);
  await run();
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.includes(ready.id), true);
  assert.equal(messages[0].includes(young.id), false);
  assert.equal(record(2)?.pending[0]?.id, young.id);
});

void test("a later sibling's forge read can invalidate an earlier pending ID and reveal a question", async (t) => {
  const { f, dir, end, run, record, messages } = fixture(t);
  const removed = end();
  const held = end("closed", { pr: 2 });
  f.forge = (pr) => {
    if (pr === 2) {
      removeWatch(dir, removed.repo, removed.pr, START);
      f.safety = { target: "question", listener: "none" };
    }
    return reply({ ...pull, number: pr });
  };
  await run();
  assert.equal(messages.length, 0);
  assert.equal(record(), undefined);
  assert.equal(record(2)?.pending[0]?.held?.reason, "question");
  f.forge = (pr) => reply({ ...pull, number: pr });
  f.safety = { target: "clear", listener: "none" };
  await run();
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.includes(removed.id), false);
  assert.equal(record(2)?.delivered[0]?.notice.id, held.id);
});

void test("a slow sibling forge read cannot make an earlier observation deliverable after it expires", async (t) => {
  const { f, end, run, record, messages } = fixture(t);
  const first = end();
  const second = end("closed", { pr: 2 });
  let merged = false;
  let clock = START + 60_000;
  f.forge = (pr) => {
    if (pr === 2) {
      merged = true;
      f.time((clock += 3000));
    }
    return reply({ ...pull, number: pr, merged: pr === 1 && merged });
  };
  await run();
  assert.equal(messages.length, 1);
  assert.equal(messages[0]?.includes(second.id), true);
  assert.equal(messages[0].includes(first.id), false);
  assert.equal(record()?.pending[0]?.id, first.id);
  await run();
  assert.equal(messages.length, 1);
  assert.equal(record(), undefined);
});

void test("the byte limit defers excess notices with their fact keys intact", async (t) => {
  const { f, end, run, record, events, messages } = fixture(t);
  const watches = Array.from({ length: 25 }, (_, i) =>
    end("closed", { pr: i + 1, inspect: "é".repeat(250) }),
  );
  f.safety = { target: "question", listener: "none" };
  await run();
  assert.equal(record()?.pending[0]?.held?.reason, "question");
  f.safety = { target: "clear", listener: "none" };
  await run();
  assert.equal(messages.length, 1);
  assert.ok(new TextEncoder().encode(messages[0]).byteLength <= 16 * 1024);
  const deferred = watches.filter(({ pr }) => record(pr)?.pending.length === 1);
  assert.ok(deferred.length > 0 && deferred.length < watches.length);
  assert.equal(
    events.filter((event) => event === "forge").length,
    watches.length - deferred.length,
  );
  for (const { pr } of deferred) assert.equal(record(pr)?.pending[0]?.held, undefined);
  await run();
  assert.equal(messages.length, 2);
  for (const { id, pr } of watches) {
    assert.equal(messages.filter((message) => message.includes(id)).length, 1);
    assert.equal(record(pr)?.delivered[0]?.notice.id, id);
  }
});

void test("a ready notice survives slow permanent forge failures, even when its own read is slow", async (t) => {
  for (const delay of [0, 1500]) {
    const { f, end, run, record, messages } = fixture(t);
    const ready = end();
    for (let pr = 2; pr <= 6; pr++) end("closed", { pr });
    f.safety = { target: "question", listener: "none" };
    await run();
    f.safety = { target: "clear", listener: "none" };
    let clock = START + 60_000;
    f.forge = (pr) => {
      clock += pr === 1 ? delay : 1500;
      f.time(clock);
      return pr === 1 ? reply() : reply({}, 404);
    };
    await run();
    await run();
    assert.equal(messages.length, 1);
    assert.equal(record()?.delivered[0]?.notice.id, ready.id);
    assert.equal(record(6)?.pending.length, 1);
    assert.notEqual(record(6)?.pending[0]?.held?.reason, "question");
  }
});

void test("when every ready notice has a slow forge read, each pass makes progress", async (t) => {
  const { f, end, run, record, messages } = fixture(t);
  const watches = Array.from({ length: 6 }, (_, i) => end("closed", { pr: i + 1 }));
  let clock = START + 60_000;
  f.forge = (pr) => {
    clock += 1500;
    f.time(clock);
    return reply({ ...pull, number: pr });
  };
  for (let pass = 0; pass < watches.length; pass++) {
    await run();
    assert.equal(messages.length, pass + 1);
  }
  for (const { id, pr } of watches) assert.equal(record(pr)?.delivered[0]?.notice.id, id);
});
