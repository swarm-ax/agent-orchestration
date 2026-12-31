import assert from "node:assert/strict";
import { mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { createDelivery } from "./deliver.ts";
import type { Reply } from "./github.ts";
import type { decideNotice } from "./notice-decision.ts";
import { addWatch, endWatch, readRecord, recordPath, removeWatch } from "./store.ts";

type DecisionInput = Parameters<typeof decideNotice>[0];
type Safety = Pick<DecisionInput, "target" | "listener" | "proof">;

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
 * Merge / later visit / gone    Drop by ID       Other IDs and watch     Send or record delivery
 * Exact proof / foreign proof   Record / send    Unrelated facts         Suppress from activity or a different visit
 * Refusal / success             Retry / record   Other notices           Ack before true
 * Send-record interruption      Same-key repeat  Pending until ack       Resend after recorded ack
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
  const run = createDelivery(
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
  return { ...f, f, run };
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
    assert.deepEqual(events, ["forge", "safety"]);
    assert.equal(record()?.pending[0]?.held?.reason, "question");
    f.forge = () => reply({ ...pull, head: { sha: "b".repeat(40) } });
    f.safety = { target: "clear", listener: "none", proof: null };
    events.length = 0;
    await run();
    assert.deepEqual(events, ["forge", "safety", "send"]);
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

void test("merged, re-registered and gone notices drop without an acknowledgement", async (t) => {
  for (const reason of ["merged", "active visit", "ended visit", "gone"]) {
    const { f, end, run, record, register, messages } = fixture(t);
    end();
    f.safety = { target: "question", listener: "none", proof: null };
    await run();
    assert.equal(record()?.pending[0]?.held?.reason, "question");
    if (reason === "merged") f.forge = () => reply({ ...pull, merged: true, state: "closed" });
    if (reason === "active visit") register();
    if (reason === "ended visit") end();
    if (reason === "gone") f.safety = { target: "gone", listener: "none", proof: null };
    await run();
    assert.equal(record()?.pending.length ?? 0, reason === "ended visit" ? 1 : 0);
    assert.equal(record()?.delivered.length ?? 0, 0);
    assert.equal(messages.length, 0);
    assert.equal(
      record()?.watch !== null && record()?.watch !== undefined,
      reason === "active visit",
    );
  }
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
  const { f, dir, end, run, record, messages } = fixture(t);
  const watch = end("unavailable", { head: null });
  f.forge = () => reply({ message: "untrusted forge text" }, 404);
  f.accept = () => false;
  await run();
  assert.equal(record()?.pending.length, 1);
  assert.equal(record()?.delivered.length, 0);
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
  await run();
  await run();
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
  assert.deepEqual(events, ["forge", "safety"]);
  assert.equal(record()?.pending[0]?.outcome, "closed");
  assert.equal(record()?.delivered.length, 0);
  assert.equal(messages.length, 0);
});
