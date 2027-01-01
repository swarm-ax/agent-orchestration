import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  closeSync,
  constants,
  existsSync,
  linkSync,
  mkdtempSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { drainOutbox, type DrainOptions } from "./outbox-reader.ts";
import { underLock } from "./state.ts";
import { runFleetTick } from "./supervise.ts";

const OUTBOX = ".supervision.envelopes.jsonl";
const CURSOR = ".supervision.delivery-cursor.json";

function scratch(t: TestContext): string {
  const dir = mkdtempSync(join(tmpdir(), "ao-outbox-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

const line = (id: string) => JSON.stringify({ id, kind: "status", summary: id }) + "\n";

/** A delivery command that appends each stdin envelope id to `log`; it fails while `log.fail`. */
function adapter(dir: string): { command: string[]; sent: () => string[] } {
  const log = join(dir, "sent.log");
  const script = `
    const fs = require("node:fs");
    const body = fs.readFileSync(0, "utf8");
    if (fs.existsSync(${JSON.stringify(log + ".fail")})) process.exit(1);
    fs.appendFileSync(${JSON.stringify(log)}, JSON.parse(body).id + "\\n");
  `;
  writeFileSync(join(dir, "adapter.cjs"), script);
  return {
    command: [process.execPath, join(dir, "adapter.cjs")],
    sent: () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : []),
  };
}

const options = (command: readonly string[] | undefined): DrainOptions => ({
  delivery: { command, invalid: undefined },
  env: { PATH: process.env.PATH },
});

void test("outbox: empty, then one, then many, delivered once each", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  assert.deepEqual(drainOutbox(dir, options(command)), { delivered: 0, pending: 0, notes: [] });
  assert.equal(existsSync(join(dir, CURSOR)), false);
  writeFileSync(join(dir, OUTBOX), line("a"));
  assert.equal(drainOutbox(dir, options(command)).delivered, 1);
  appendFileSync(join(dir, OUTBOX), line("b") + line("c"));
  assert.equal(drainOutbox(dir, options(command)).delivered, 2);
  assert.equal(drainOutbox(dir, options(command)).delivered, 0);
  assert.deepEqual(sent(), ["a", "b", "c"]);
});

void test("outbox: a partial last line waits for its newline", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  const second = line("b");
  writeFileSync(join(dir, OUTBOX), line("a") + second.slice(0, 7));
  assert.equal(drainOutbox(dir, options(command)).delivered, 1);
  appendFileSync(join(dir, OUTBOX), second.slice(7));
  assert.equal(drainOutbox(dir, options(command)).delivered, 1);
  assert.deepEqual(sent(), ["a", "b"]);
});

void test("outbox: a failed delivery keeps the cursor and is retried, nothing dropped", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  writeFileSync(join(dir, OUTBOX), line("a"));
  drainOutbox(dir, options(command));
  const cursor = readFileSync(join(dir, CURSOR), "utf8");
  appendFileSync(join(dir, OUTBOX), line("b") + line("c"));
  writeFileSync(join(dir, "sent.log.fail"), "");
  const failed = drainOutbox(dir, options(command));
  assert.equal(failed.failure?.code, "delivery-exit");
  assert.deepEqual([failed.delivered, failed.pending], [0, 2]);
  assert.equal(readFileSync(join(dir, CURSOR), "utf8"), cursor);
  rmSync(join(dir, "sent.log.fail"));
  assert.equal(drainOutbox(dir, options(command)).delivered, 2);
  assert.deepEqual(sent(), ["a", "b", "c"]);
});

void test("outbox: timeout is not delivered", (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, OUTBOX), line("a"));
  const slow = [process.execPath, "-e", "setTimeout(() => {}, 30000)"];
  const got = drainOutbox(dir, {
    delivery: { command: slow, invalid: undefined },
    env: {},
    timeoutSeconds: 1,
  });
  assert.equal(got.failure?.code, "delivery-timeout");
  assert.equal(existsSync(join(dir, CURSOR)), false);
});

void test("outbox: a crash between send and cursor write re-delivers the same id", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  writeFileSync(join(dir, OUTBOX), line("a"));
  drainOutbox(dir, options(command));
  const before = readFileSync(join(dir, CURSOR), "utf8");
  appendFileSync(join(dir, OUTBOX), line("b"));
  drainOutbox(dir, options(command));
  writeFileSync(join(dir, CURSOR), before);
  drainOutbox(dir, options(command));
  assert.deepEqual(sent(), ["a", "b", "b"]);
});

void test("outbox: rotation between runs neither loses nor re-delivers, and .1 is consumed", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  const path = join(dir, OUTBOX);
  writeFileSync(path, line("a"));
  drainOutbox(dir, options(command));
  appendFileSync(path, line("b"));
  renameSync(path, `${path}.1`);
  writeFileSync(path, line("c") + line("d"));
  assert.equal(drainOutbox(dir, options(command)).delivered, 3);
  assert.equal(existsSync(`${path}.1`), false);
  appendFileSync(path, line("e"));
  assert.equal(drainOutbox(dir, options(command)).delivered, 1);
  assert.deepEqual(sent(), ["a", "b", "c", "d", "e"]);
});

void test("outbox: a fully delivered file rotated away is not sent again", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  const path = join(dir, OUTBOX);
  writeFileSync(path, line("a"));
  drainOutbox(dir, options(command));
  renameSync(path, `${path}.1`);
  writeFileSync(path, line("b"));
  drainOutbox(dir, options(command));
  assert.deepEqual(sent(), ["a", "b"]);
});

void test("outbox: missing, corrupt or out-of-range cursor restarts at the head", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  writeFileSync(join(dir, OUTBOX), line("a"));
  drainOutbox(dir, options(command));
  writeFileSync(join(dir, CURSOR), "{broken");
  const corrupt = drainOutbox(dir, options(command));
  assert.equal(corrupt.delivered, 1);
  assert.ok(corrupt.notes.join().includes("outbox-cursor-invalid"));
  writeFileSync(join(dir, OUTBOX), "");
  assert.equal(drainOutbox(dir, options(command)).delivered, 0);
  writeFileSync(join(dir, OUTBOX), "\n");
  assert.equal(drainOutbox(dir, options(command)).delivered, 0);
  writeFileSync(join(dir, OUTBOX), line("a"));
  const beyond = JSON.parse(readFileSync(join(dir, CURSOR), "utf8")) as Record<string, unknown>;
  writeFileSync(join(dir, CURSOR), JSON.stringify({ ...beyond, offset: 1 << 20 }));
  assert.equal(drainOutbox(dir, options(command)).delivered, 1);
  writeFileSync(join(dir, OUTBOX), line("z"));
  assert.equal(drainOutbox(dir, options(command)).delivered, 1);
  assert.deepEqual(sent(), ["a", "a", "a", "z"]);
});

void test("outbox: a torn line is kept aside and does not block the rest", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  writeFileSync(join(dir, OUTBOX), '{"id":"to\n' + line("a"));
  const got = drainOutbox(dir, options(command));
  assert.equal(got.delivered, 1);
  assert.ok(got.notes.join().includes("outbox-bad-line"));
  assert.equal(readFileSync(join(dir, ".supervision.rejected.jsonl"), "utf8"), '{"id":"to\n');
  assert.deepEqual(sent(), ["a"]);
});

void test("outbox: no command keeps every envelope and says so once", (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, OUTBOX), line("a") + line("b"));
  const got = drainOutbox(dir, options(undefined));
  assert.equal(got.failure?.code, "delivery-command-missing");
  assert.deepEqual([got.delivered, got.pending], [0, 2]);
  assert.equal(existsSync(join(dir, CURSOR)), false);
});

void test("outbox: a link is refused", (t) => {
  const dir = scratch(t);
  writeFileSync(join(dir, "other"), line("a"));
  symlinkSync(join(dir, "other"), join(dir, OUTBOX));
  assert.equal(drainOutbox(dir, options(["true"])).failure?.code, "outbox-unreadable");
});

void test("outbox: the time budget leaves the rest for the next run", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  writeFileSync(join(dir, OUTBOX), line("a") + line("b"));
  let now = 0;
  const got = drainOutbox(dir, { ...options(command), clock: () => (now += 40_000) });
  assert.deepEqual([got.delivered, got.pending], [1, 1]);
  assert.deepEqual(sent(), ["a"]);
});

function fleet(t: TestContext, delivery: readonly string[] | undefined) {
  const dir = scratch(t);
  const assets = join(dir, "assets.yaml");
  const extra =
    delivery === undefined
      ? ""
      : `  supervision:\n    delivery_command: ${JSON.stringify(delivery)}\n`;
  writeFileSync(
    assets,
    `preferences:\n  tick: {sources: local}\n  fleet: {supervisor: "on"}\n${extra}`,
  );
  writeFileSync(join(dir, OUTBOX), line("a"));
  const run = () =>
    runFleetTick(
      { env: { PATH: process.env.PATH }, home: dir, assets, plansDir: dir },
      "supervise",
    );
  return { dir, run };
}

void test("supervise drains the outbox; a held lock delivers nothing", (t) => {
  const seen = scratch(t);
  const { command, sent } = adapter(seen);
  const { dir, run } = fleet(t, command);
  underLock(dir, () => run());
  assert.deepEqual(sent(), []);
  run();
  run();
  assert.deepEqual(sent(), ["a"]);
});

void test("supervise reports a failed delivery and stays quiet without a command", (t) => {
  const { run } = fleet(t, ["false"]);
  const failed = run();
  assert.ok(failed.status === "fleet");
  assert.ok(failed.errors.join().includes("delivery-exit"));
  const silent = fleet(t, undefined).run();
  assert.ok(silent.status === "fleet");
  assert.deepEqual(silent.errors, []);
  assert.ok(!silent.notes.join().includes("delivery"));
});

void test("outbox: a linked rejected file is refused, its target stays and the rest is sent", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  writeFileSync(join(dir, "victim.txt"), "keep\n");
  symlinkSync(join(dir, "victim.txt"), join(dir, ".supervision.rejected.jsonl"));
  writeFileSync(join(dir, OUTBOX), '{"id":"to\n' + line("a"));
  const got = drainOutbox(dir, options(command));
  assert.equal(got.failure?.code, "outbox-unreadable");
  assert.equal(got.delivered, 1);
  assert.equal(readFileSync(join(dir, "victim.txt"), "utf8"), "keep\n");
  assert.deepEqual(sent(), ["a"]);
});

void test("outbox: a FIFO rejected file never hangs the reader, with or without a reader", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  const fifo = join(dir, ".supervision.rejected.jsonl");
  assert.equal(spawnSync("mkfifo", [fifo]).status, 0);
  writeFileSync(join(dir, OUTBOX), "not json\n" + line("a"));
  const module = new URL("./outbox-reader.ts", import.meta.url).href;
  const child = `const { drainOutbox } = await import(${JSON.stringify(module)});
    process.stdout.write(JSON.stringify(drainOutbox(${JSON.stringify(dir)}, ${JSON.stringify({
      delivery: { command },
      env: { PATH: process.env.PATH },
    })})));`;
  const run = () =>
    spawnSync(process.execPath, ["--input-type=module", "-e", child], {
      encoding: "utf8",
      timeout: PROCESS_HANG_TIMEOUT_MS,
    });
  const alone = run();
  assert.equal(alone.status, 0, alone.stderr);
  assert.ok(alone.stdout.includes('"code":"outbox-unreadable"'), alone.stdout);
  assert.deepEqual(sent(), ["a"]);
  const reader = openSync(fifo, constants.O_RDONLY | constants.O_NONBLOCK);
  t.after(() => closeSync(reader));
  writeFileSync(join(dir, OUTBOX), "still not json\n" + line("b"));
  const read = run();
  assert.equal(read.status, 0, read.stderr);
  assert.ok(read.stdout.includes('"code":"outbox-unreadable"'), read.stdout);
  assert.deepEqual(sent(), ["a", "b"]);
});

void test("supervise reports an invalid delivery command on a quiet run", (t) => {
  const { dir, run } = fleet(t, undefined);
  rmSync(join(dir, OUTBOX));
  appendFileSync(join(dir, "assets.yaml"), '  supervision:\n    delivery_command: "not-a-list"\n');
  run();
  const quiet = run();
  assert.ok(quiet.status === "fleet");
  assert.ok(quiet.errors.join().includes("delivery-command-invalid"), quiet.errors.join());
});

void test("outbox: a linked or FIFO cursor stops the drain before any delivery", (t) => {
  for (const kind of ["link", "fifo"]) {
    const dir = scratch(t);
    const { command, sent } = adapter(dir);
    writeFileSync(join(dir, OUTBOX), line("a"));
    writeFileSync(join(dir, "victim.txt"), "keep\n");
    if (kind === "link") symlinkSync(join(dir, "victim.txt"), join(dir, CURSOR));
    else assert.equal(spawnSync("mkfifo", [join(dir, CURSOR)]).status, 0);
    for (const got of [drainOutbox(dir, options(command)), drainOutbox(dir, options(command))])
      assert.equal(got.failure?.code, "outbox-unreadable", kind);
    assert.deepEqual(sent(), [], kind);
    assert.equal(readFileSync(join(dir, "victim.txt"), "utf8"), "keep\n");
  }
});

/** An adapter that delivers envelope `a` and fails on any other. */
function onlyA(dir: string): string[] {
  const script = `process.exit(JSON.parse(require("node:fs").readFileSync(0, "utf8")).id === "a" ? 0 : 1);`;
  writeFileSync(join(dir, "only-a.cjs"), script);
  return [process.execPath, join(dir, "only-a.cjs")];
}

void test("outbox: an unkept line is never passed, so every run reports it until repaired", (t) => {
  for (const rotated of [false, true]) {
    const dir = scratch(t);
    const command = onlyA(dir);
    const rejected = join(dir, ".supervision.rejected.jsonl");
    writeFileSync(join(dir, "victim.txt"), "keep\n");
    symlinkSync(join(dir, "victim.txt"), rejected);
    if (rotated) {
      writeFileSync(join(dir, `${OUTBOX}.1`), "bad-line-lost-forever\n");
      writeFileSync(join(dir, OUTBOX), line("b"));
    } else writeFileSync(join(dir, OUTBOX), "bad-line-lost-forever\n" + line("a") + line("b"));
    for (const pass of [drainOutbox(dir, options(command)), drainOutbox(dir, options(command))]) {
      assert.equal(pass.failure?.code, "delivery-exit");
      assert.ok(pass.notes.join().includes("outbox-bad-line"), `${rotated}: ${pass.notes.join()}`);
      assert.equal(pass.pending, 2);
    }
    rmSync(rejected);
    drainOutbox(dir, options(command));
    assert.equal(readFileSync(rejected, "utf8"), "bad-line-lost-forever\n");
    assert.equal(drainOutbox(dir, options(command)).pending, 1);
    assert.equal(readFileSync(rejected, "utf8"), "bad-line-lost-forever\n");
  }
});

void test("outbox: a tail without a newline in .1 is sent or set aside before .1 goes", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  const path = join(dir, OUTBOX);
  writeFileSync(`${path}.1`, line("a") + line("b").trimEnd());
  drainOutbox(dir, options(command));
  assert.equal(existsSync(`${path}.1`), false);
  writeFileSync(`${path}.1`, '{"id":"to');
  const got = drainOutbox(dir, options(command));
  assert.ok(got.notes.join().includes("outbox-bad-line"));
  assert.equal(readFileSync(join(dir, ".supervision.rejected.jsonl"), "utf8"), '{"id":"to\n');
  assert.deepEqual(sent(), ["a", "b"]);
});

void test("outbox: a hard-linked rejected file is refused and its target stays", (t) => {
  const dir = scratch(t);
  const { command, sent } = adapter(dir);
  writeFileSync(join(dir, "victim.txt"), "keep\n");
  linkSync(join(dir, "victim.txt"), join(dir, ".supervision.rejected.jsonl"));
  writeFileSync(join(dir, OUTBOX), "bad\n" + line("a"));
  const got = drainOutbox(dir, options(command));
  assert.equal(got.failure?.code, "outbox-unreadable");
  assert.equal(readFileSync(join(dir, "victim.txt"), "utf8"), "keep\n");
  assert.deepEqual(sent(), ["a"]);
});
