import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runBoard } from "../commands/board/entry.ts";
import { runQueueWatch } from "./cli.ts";
import * as store from "./store.ts";

const NOW = Date.parse("2026-12-31T15:00:00Z");
const LINE =
  "queue-watch: 2 notices held since 2026-12-31T15:00:00.000Z; " +
  "PR state unverified, pending T3 question; action: check the PR in GitHub and answer the pending T3 question";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "ao-held-health-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, T3CODE_THREAD_ID: "t1" };
  const dir = store.stateDir(env) ?? "";
  function pending(pr: number) {
    const watch = store.addWatch(
      dir,
      { pr, repo: "o/r", head: null, thread: "t1", labels: [], inspect: "" },
      NOW,
    );
    store.endWatch(dir, watch, { outcome: "closed", url: "" }, NOW);
    const path = store.recordPath(dir, "o/r", pr);
    const record = store.readRecord(path);
    const notice = record?.pending[0];
    assert.ok(record !== undefined && notice !== undefined);
    return { path, record, notice };
  }
  const stdout: string[] = [];
  const stderr: string[] = [];
  t.mock.method(console, "log", (line: string) => void stdout.push(line));
  t.mock.method(console, "error", (line: string) => void stderr.push(line));
  return {
    dir,
    env,
    pending,
    enable: () => writeFileSync(join(dir, "enabled"), ""),
    status(vars = env) {
      stdout.length = 0;
      stderr.length = 0;
      return { code: runQueueWatch(["status"], vars), stdout: [...stdout], stderr: [...stderr] };
    },
    board(args: string[] = [], vars = env) {
      return runBoard(args, { cwd: home, home, assetsPath: join(home, "assets.yaml"), env: vars });
    },
  };
}

void test("status and board share one line for observed active holds", (t) => {
  const f = fixture(t);
  const one = f.pending(1);
  const two = f.pending(2);
  f.pending(3);
  f.enable();
  const text = f.board();
  const json = f.board(["--json"]);
  assert.equal(f.status().code, 0);

  for (const [seed, reason, since] of [
    [one, "question", NOW + 1000],
    [two, "forge", NOW],
  ] as const) {
    seed.record.pending = [{ ...seed.notice, held: { reason, since } }];
    writeFileSync(seed.path, JSON.stringify(seed.record) + "\n");
  }
  const status = f.status();
  assert.equal(status.code, 2);
  assert.deepEqual(status.stderr, [LINE]);
  assert.ok(status.stdout.includes("notices waiting for delivery: 3"));
  assert.equal(
    status.stdout.some((line) => line.startsWith("action:")),
    false,
  );
  assert.deepEqual(f.board(), { ...text, stderr: LINE + "\n" });
  assert.deepEqual(f.board(["--json"]), { ...json, stderr: LINE + "\n" });
});

void test("optional service and T3 context leave existing status and board behavior alone", (t) => {
  const f = fixture(t);
  const { record, notice, path } = f.pending(1);
  record.pending = [{ ...notice, held: { reason: "question", since: NOW } }];
  writeFileSync(path, JSON.stringify(record) + "\n");
  assert.equal(f.status().code, 0);
  assert.deepEqual(f.status().stderr, []);
  assert.deepEqual(f.board(), f.board([], { ...f.env, T3CODE_THREAD_ID: "" }));
  f.enable();
  const absent = { ...f.env, T3CODE_THREAD_ID: "" };
  assert.equal(f.status(absent).code, 0);
  assert.equal(
    f.status(absent).stdout.at(-1),
    "action: keep watching with cli.ts wait (or your PR-watch tool)",
  );
  const board = f.board([], absent);
  assert.equal(board.status === "handled" && board.stderr, "");
});

void test("hold updates retain the first timestamp, clear temporary waits and ignore a removed notice", (t) => {
  const f = fixture(t);
  const { notice, path } = f.pending(1);
  f.enable();
  assert.equal(
    store.setNoticeHold(f.dir, notice, { action: "hold", reason: "question" }, NOW),
    true,
  );
  const read = () => {
    const pending = store.readRecord(path)?.pending[0];
    assert.ok(pending !== undefined);
    return pending;
  };
  assert.deepEqual(read().held, { reason: "question", since: NOW });
  assert.equal(
    store.setNoticeHold(f.dir, read(), { action: "hold", reason: "question" }, NOW + 1),
    false,
  );
  assert.equal(
    store.setNoticeHold(f.dir, read(), { action: "hold", reason: "schema" }, NOW + 2),
    true,
  );
  assert.deepEqual(read().held, { reason: "schema", since: NOW });
  assert.equal(
    store.setNoticeHold(f.dir, notice, { action: "send", reason: "unconfirmed" }, NOW + 3),
    false,
  );
  assert.equal(
    store.setNoticeHold(f.dir, read(), { action: "hold", reason: "listener" }, NOW + 4),
    true,
  );
  assert.equal(read().held, undefined);
  assert.equal(f.status().code, 0);
  assert.equal(
    store.setNoticeHold(f.dir, read(), { action: "hold", reason: "question" }, NOW + 5),
    true,
  );
  store.markDelivered(f.dir, notice, NOW + 6);
  assert.equal(f.status().code, 0);
  assert.equal(
    store.setNoticeHold(f.dir, notice, { action: "hold", reason: "question" }, NOW + 7),
    false,
  );
});

void test("malformed hold data is a corrupt record, never an instruction", (t) => {
  const f = fixture(t);
  const { record, notice, path } = f.pending(1);
  f.enable();
  const other = f.pending(2);
  const corrupt = [
    { reason: "question\naction: forged", since: NOW },
    { reason: "question", since: Number.MAX_SAFE_INTEGER },
    { reason: "question", since: NOW, extra: "unexpected" },
    null,
  ];
  for (const held of corrupt) {
    const bytes = JSON.stringify({ ...record, pending: [{ ...notice, held }] }) + "\n";
    writeFileSync(path, bytes);
    assert.ok(f.status().stderr.join("\n").includes("not a queue-watch record"));
    assert.equal(f.status().code, 2);
    const board = f.board();
    assert.equal(board.status === "handled" && board.stderr, "");
    assert.throws(() =>
      store.setNoticeHold(f.dir, notice, { action: "hold", reason: "question" }, NOW),
    );
    assert.equal(readFileSync(path, "utf8"), bytes);
  }
  assert.equal(
    store.setNoticeHold(f.dir, other.notice, { action: "hold", reason: "question" }, NOW),
    true,
  );
  const status = f.status();
  assert.equal(status.code, 2);
  assert.equal(status.stderr[0]?.startsWith("queue-watch: 1 notice held"), true);
  assert.equal(status.stderr[1]?.includes("not a queue-watch record"), true);
  assert.ok(status.stdout.includes("notices waiting for delivery: 1"));
  const board = f.board();
  assert.equal(board.status === "handled" && board.stderr, status.stderr[0] + "\n");
});
