import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";

import { FrameOverflow, lineReader } from "./daemon-frames.ts";
import { grouped } from "./daemon-group.ts";
import { keyed } from "./daemon-rpc.ts";

const write = { method: "mutate", params: { argv: ["--idempotency-key=abc"] } };

function capture(delay: number) {
  const lines: string[] = [];
  const { dispatch } = grouped({ delay, durable: true }, (line) => {
    lines.push(line);
    return Promise.resolve(line);
  });
  const submit = (line: string, batch: boolean) =>
    dispatch(line, batch ? write : { method: "query" });
  return { lines, submit };
}

await test("flush at the first deadline, at 128 or before a query", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const { lines, submit } = capture(25);
  const first = submit("a", true);
  t.mock.timers.tick(24);
  const second = submit("b", true);
  assert.equal(lines.length, 0);
  t.mock.timers.tick(1);
  assert.deepEqual(lines, ["2\ta", "b"]);
  assert.deepEqual(await Promise.all([first, second]), lines);
  const clients = Array.from({ length: 127 }, () => submit("write", true));
  assert.equal(lines.length, 2);
  clients.push(submit("last", true));
  assert.equal(lines.length, 130);
  assert.equal(lines[2], "128\twrite");
  clients.push(submit("next", true), submit("query", false));
  assert.deepEqual(lines.slice(-2), ["1\tnext", "1\tquery"]);
  await Promise.all(clients);
});

await test("zero delay passes through and unkeyed requests are barriers", async () => {
  const { lines, submit } = capture(0);
  const each = [submit("a", true), submit("b", true)];
  assert.deepEqual(lines, ["1\ta", "1\tb"]);
  await Promise.all(each);
  const params = { argv: ["--idempotency-key=abc"] };
  assert.ok(keyed({ method: "mutate", params }));
  assert.ok(!keyed({ method: "query", params }));
  assert.ok(!keyed({ method: "mutate", params: { argv: [] } }));
});

await test("durability off sends keyed mutations at once on the direct protocol", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const lines: string[] = [];
  const send = (line: string) => {
    lines.push(line);
    return Promise.resolve(line);
  };
  const off = grouped({ delay: 25, durable: false }, send).dispatch("off", write);
  assert.deepEqual(lines, ["off"]);
  const on = grouped({ delay: 25, durable: true }, send).dispatch("on", write);
  assert.deepEqual(lines, ["off"]);
  t.mock.timers.tick(25);
  assert.deepEqual(lines, ["off", "1\ton"]);
  assert.deepEqual(await Promise.all([off, on]), lines);
});

await test("lineReader frames LF lines in order and ends at EOF", async () => {
  const input = new PassThrough();
  const lines = lineReader(input);
  const first = [lines.next(), lines.next()];
  input.write("a\nb");
  input.write("c\n");
  assert.deepEqual(await Promise.all(first), ["a", "bc"]);
  input.write("d\ne\npartial");
  assert.equal(await lines.next(), "d");
  input.end();
  assert.equal(await lines.next(), "e");
  assert.equal(await lines.next(), undefined);
});

await test("lineReader resumes after a burst answered pending readers", async () => {
  const input = new PassThrough();
  const lines = lineReader(input, Infinity, 4);
  const waiting = Array.from({ length: 8 }, () => lines.next());
  input.write("0\n1\n2\n3\n4\n5\n6\n7\n");
  assert.deepEqual(await Promise.all(waiting), ["0", "1", "2", "3", "4", "5", "6", "7"]);
  assert.equal(input.isPaused(), false);
  const next = lines.next();
  input.write("8\n");
  assert.equal(await next, "8");
});

await test("lineReader pauses unread lines and rejects an oversize frame after them", async () => {
  const input = new PassThrough();
  const lines = lineReader(input, 8, 2);
  input.write("a\nb\nc\n");
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(input.isPaused(), true);
  assert.equal(await lines.next(), "a");
  assert.equal(input.isPaused(), true);
  assert.equal(await lines.next(), "b");
  assert.equal(input.isPaused(), false);
  input.write("123456789\n");
  assert.equal(await lines.next(), "c");
  await assert.rejects(lines.next(), FrameOverflow);
});

await test("lineReader rejects with a stream error and keeps an error listener", async () => {
  const input = new PassThrough();
  const lines = lineReader(input);
  input.write("a\npartial");
  const failure = new Error("reset");
  const [first, second] = [lines.next(), lines.next()];
  input.destroy(failure);
  assert.equal(await first, "a");
  await assert.rejects(second, failure);
  await assert.rejects(lines.next(), failure);
  assert.equal(input.listenerCount("error") > 0, true);
  input.emit("error", new Error("late reset"));
});

await test("lineReader bounds unread bytes, not only unread lines", async () => {
  const input = new PassThrough({ highWaterMark: 64 * 1024 * 1024 });
  const limit = 1024 * 1024;
  const lines = lineReader(input, limit, 64, 256 * 1024);
  const line = Buffer.alloc(limit, 120);
  line[limit - 1] = 10;
  for (let i = 0; i < 64; i++) input.write(line);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(input.isPaused(), true);
  const consumed = 64 * limit - input.readableLength - input.writableLength;
  assert.ok(consumed <= 256 * 1024 + limit, `reader holds ${consumed} bytes`);
  for (let i = 0; i < 64; i++) assert.equal((await lines.next())?.length, limit - 1);
});
