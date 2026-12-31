import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { dropTokens, ghTransport } from "./github.ts";

// Inert: it only has to be recognizable wherever it must not appear.
const MARKER = "inert-marker-0123456789";
const MINUTE = 60_000;

/** A `gh` that records its arguments and environment, runs `before` and answers `reply`. */
function fakeGh(t: TestContext, reply: string | Buffer, exit = 0, before = "") {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-gh-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  mkdirSync(join(home, "bin"));
  const file = (name: string) => join(home, name);
  writeFileSync(file("reply"), reply);
  writeFileSync(
    file("bin/gh"),
    `#!/bin/sh\nprintf '%s\\n' "$*" >> "$HOME/calls"\nenv > "$HOME/env"\n${before}\necho "${MARKER}" >&2\ncat "$HOME/reply"\nexit ${exit}\n`,
  );
  chmodSync(file("bin/gh"), 0o755);
  const env = { HOME: home, PATH: `${file("bin")}:/usr/bin:/bin` };
  return { home, file, env, read: (name: string) => readFileSync(file(name), "utf8") };
}
const until = async (failure: string, done: () => boolean) => {
  for (let turn = 0; !done(); turn++) {
    assert.ok(turn < 3_000_000, failure);
    await new Promise((next) => setImmediate(next));
  }
};
const ended = (pid: number) => {
  try {
    return readFileSync(`/proc/${pid}/stat`, "utf8").includes(") Z ");
  } catch {
    return true;
  }
};
/** Shell that writes `pids`, this gh and its background child, once both run. */
const NOTE_PIDS = 'echo "$$ $!" > "$HOME/tmp"; mv "$HOME/tmp" "$HOME/pids"';

const http = (status: string, headers: string[] = [], body = "") =>
  `HTTP/2.0 ${status}\n${["Server: github.com", ...headers].map((line) => `${line}\r\n`).join("")}\r\n${body}`;
const NOTE = `{"message":"${MARKER}"}`;

void test("a conditional read is one gh call; its 304 is an answer although gh exits 1", async (t) => {
  const gh = fakeGh(t, http("304 Not Modified", ['Etag: "2"']), 1);
  const reply = await ghTransport(gh.env).get("/repos/o/r/pulls", '"1"');
  assert.deepEqual([reply.status, reply.etag, reply.error], [304, '"2"', ""]);
  assert.equal(
    gh.read("calls"),
    'api --include --method GET --hostname github.com -H If-None-Match: "1" /repos/o/r/pulls\n',
  );
});

void test("a body keeps its bytes and headers match in any case", async (t) => {
  const body = `[{"a":"ñ\\r\\n${"é".repeat(300_000)}"}]\r\n\r\n`;
  const gh = fakeGh(t, http("200 OK", ['ETag: W/"é"'], body));
  const reply = await ghTransport(gh.env).get("/x", "");
  assert.deepEqual([reply.status, reply.etag, reply.error], [200, 'W/"é"', ""]);
  assert.ok(reply.body === body);
});

void test("only a whole answer that gh ended as it should is one", async (t) => {
  const ok = (body: string) => http("200 OK", ['ETag: "9"'], body);
  const whole: [string, number, number][] = [
    [ok("[]"), 0, 200],
    [http("304 Not Modified"), 1, 304],
    [http("404 Not Found", ['ETag: "9"'], NOTE), 1, 404],
    [http("403 Forbidden", [], NOTE), 1, 403],
  ];
  const partial: [string, string | Buffer, number, string?][] = [
    ["200 and exit 1", ok("[]"), 1],
    ["200 and a signal", ok("[]"), 0, 'cat "$HOME/reply"; kill -TERM $$'],
    ["200 cut short", ok('[{"a":1}'), 0],
    ["200 without a body", ok(""), 0],
    ["200 with a scalar", ok("1"), 0],
    ["200 with null", ok("null"), 0],
    ["200 with two documents", ok("[][]"), 0],
    [
      "invalid UTF-8",
      Buffer.concat([Buffer.from(ok('["')), Buffer.from([255]), Buffer.from('"]')]),
      0,
    ],
    ["304 and exit 0", http("304 Not Modified"), 0],
    ["304 with a body", http("304 Not Modified", [], "[]"), 1],
    ["404 cut short", http("404 Not Found", [], '{"message'), 1],
    ["204", http("204 No Content", [], "{}"), 0],
    ["500", http("500 Oops", [], NOTE), 1],
    ["headers cut short", "HTTP/2.0 200 OK\nServer: github.com\r\n", 0],
    ["no status", `HTTP/2.0 abc\nA: b\r\n\r\n{}`, 0],
    ["no answer", MARKER, 1],
  ];
  for (const [text, exit, status] of whole) {
    const reply = await ghTransport(fakeGh(t, text, exit).env).get("/x", "");
    assert.deepEqual([reply.status, reply.etag], [status, status === 200 ? '"9"' : ""]);
    assert.ok(!JSON.stringify(reply).includes(MARKER));
  }
  for (const [name, text, exit, before] of partial) {
    const reply = await ghTransport(fakeGh(t, text, exit, before).env).get("/x", '"1"');
    assert.deepEqual([reply.status, reply.etag, reply.body], [0, "", ""], name);
    assert.ok(reply.error !== "" && !reply.error.includes(MARKER), name);
  }
});

void test("a pause in the headers counts on any answer, also on one that is not whole", async (t) => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const spent = ["X-Ratelimit-Remaining: 0", `X-Ratelimit-Reset: ${reset}`];
  const date = new Date(Date.now() + 20 * MINUTE).toUTCString();
  const cases: [string, number, number | undefined][] = [
    [http("200 OK", spent, "[]"), 0, 10],
    [http("200 OK", spent, "["), 0, 10],
    [http("403 Forbidden", ["Retry-After: 1", ...spent], NOTE), 1, 10],
    [http("429 Too Many Requests", [`Retry-After: ${date}`], NOTE), 1, 20],
    [
      http("429 Too Many Requests", ["X-Ratelimit-Remaining: 0", "X-Ratelimit-Reset: x"], NOTE),
      1,
      1,
    ],
    [http("429 Too Many Requests", [], "<html>"), 1, 1],
    [http("403 Forbidden", [], '{"message":"secondary rate limit"}'), 1, 1],
    [http("403 Forbidden", [], NOTE), 1, undefined],
    [http("401 Unauthorized", [], NOTE), 1, 0],
    [http("503 Unavailable", ["Retry-After: 300"], NOTE), 1, 5],
  ];
  for (const [text, exit, minutes] of cases) {
    const { pauseMs } = await ghTransport(fakeGh(t, text, exit).env).get("/x", "");
    // The clock moves on between the answer and its reading.
    assert.equal(pauseMs === undefined ? undefined : Math.ceil(pauseMs / MINUTE), minutes, text);
  }
});

void test("without a login of its own gh stops the check, and the error says what to do", async (t) => {
  const reply = await ghTransport(fakeGh(t, "", 4).env).get("/x", "");
  assert.deepEqual([reply.status, reply.pauseMs], [0, 0]);
  assert.match(reply.error, pythonRegex("^gh has no login .*; action: run gh auth login$"));
});

void test("an answer is whole only when every process that writes it has ended", async (t) => {
  const script = `
    (while [ ! -e "$HOME/go" ]; do sleep 0.01; done; printf ',2]') &
    ${NOTE_PIDS}`;
  const gh = fakeGh(t, http("200 OK", [], "[1"), 0, script);
  const pending = ghTransport(gh.env).get("/x", "");
  await until("gh did not start", () => existsSync(gh.file("pids")));
  await until("gh did not exit", () => ended(Number(gh.read("pids").split(" ")[0])));
  writeFileSync(gh.file("go"), "");
  const reply = await pending;
  assert.deepEqual([reply.status, reply.body], [200, "[1,2]"]);
});

void test("past its deadline a request fails, without what it had read", async (t) => {
  const gh = fakeGh(t, http("200 OK", [], "[]"), 0, `sleep 60 &\n${NOTE_PIDS}`);
  const deadlines: (() => void)[] = [];
  const hold = (fire: () => void, ms: number) => {
    assert.equal(ms, 15_000);
    deadlines.push(fire);
  };
  t.mock.method(globalThis, "setTimeout", hold as unknown as typeof setTimeout);
  const pending = ghTransport(gh.env).get("/x", "");
  await until("gh did not start", () => existsSync(gh.file("pids")));
  const [leader = 0, child = 0] = gh.read("pids").split(" ").map(Number);
  t.after(() => process.kill(child, "SIGKILL"));
  // Gone, not only ended: until Node has collected gh, its number is still its own.
  await until("gh did not exit", () => !existsSync(`/proc/${leader}`));
  const kill = t.mock.method(process, "kill", () => true);
  for (const fire of deadlines) fire();
  const reply = await pending;
  assert.deepEqual([reply.status, reply.body, reply.error], [0, "", "gh api timed out"]);
  assert.equal(kill.mock.callCount(), 0, "gh has exited: its group can be another one");
  kill.mock.restore();
});

void test("an endless answer is cut at the cap, and gh with it", async (t) => {
  const script = 'echo $$ > "$HOME/pids"; cat "$HOME/reply"; exec cat /dev/zero';
  const gh = fakeGh(t, http("200 OK"), 0, script);
  const reply = await ghTransport(gh.env).get("/x", "");
  assert.deepEqual([reply.status, reply.body], [0, ""]);
  assert.match(reply.error, pythonRegex("^answer over 33554432 bytes "));
  await until("gh outlived the cap", () => ended(Number(gh.read("pids"))));
});

void test("a gh that cannot start is a failed check and leaves no descriptor", async (t) => {
  const { env } = fakeGh(t, "");
  const open = () => readdirSync("/proc/self/fd").length;
  const before = open();
  for (const [name, broken] of [
    ["ENOENT", { PATH: "/nonexistent" }],
    ["E2BIG", { ...env, LARGE: "x".repeat(200_000) }],
  ] as const) {
    const reply = await ghTransport(broken).get("/x", "");
    assert.deepEqual([reply.status, reply.pauseMs], [0, 0], name);
    assert.match(reply.error, pythonRegex(`^cannot run gh \\(${name}\\); action: `));
  }
  await until("a descriptor stayed open", () => open() <= before);
});

void test("a stop ends every request in flight with the children of gh", async (t) => {
  const script = `case $* in */slow*) sleep 60 &
    echo "$$ $!" > "$HOME/tmp$$"; mv "$HOME/tmp$$" "$HOME/\${*##*/}"; wait;; esac`;
  const gh = fakeGh(t, http("200 OK", [], "[]"), 0, script);
  const transport = ghTransport(gh.env);
  const names = ["slow1", "slow2", "slow3"];
  const slow = names.map((name) => transport.get(`/${name}`, ""));
  await until("gh did not start", () => names.every((name) => existsSync(gh.file(name))));
  assert.equal((await transport.get("/fast", "")).status, 200);
  transport.cancel();
  for (const reply of await Promise.all(slow))
    assert.deepEqual([reply.status, reply.error], [0, "stopping"]);
  for (const pid of names.flatMap((name) => gh.read(name).split(" ").map(Number)))
    await until(`${pid} outlived the stop`, () => ended(pid));
});

void test("a stop signals nobody once gh has exited", async (t) => {
  const kill = t.mock.method(process, "kill", () => true);
  const done = ghTransport(fakeGh(t, http("200 OK", [], "[]")).env);
  assert.equal((await done.get("/x", "")).status, 200);
  done.cancel();
  const gh = fakeGh(t, http("200 OK", [], "[]"), 0, `sleep 60 &\n${NOTE_PIDS}`);
  const held = ghTransport(gh.env);
  const pending = held.get("/x", "");
  await until("gh did not start", () => existsSync(gh.file("pids")));
  const [leader = 0, child = 0] = gh.read("pids").split(" ").map(Number);
  // Gone, not only ended: until Node has collected gh, its number is still its own.
  await until("gh did not exit", () => !existsSync(`/proc/${leader}`));
  held.cancel();
  const reply = await pending;
  assert.deepEqual([kill.mock.callCount(), ended(child)], [0, false]);
  kill.mock.restore();
  process.kill(child, "SIGKILL");
  assert.deepEqual([reply.status, reply.body, reply.error], [0, "", "stopping"]);
});

void test("no inherited token reaches gh or an error, and none stays in this process", async (t) => {
  const names = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  const tokens = Object.fromEntries(names.map((name) => [name, `${MARKER}\nsecond line`]));
  const gh = fakeGh(t, http("401 Unauthorized", [], NOTE), 1);
  const reply = await ghTransport({ ...gh.env, ...tokens, GH_DEBUG: "api" }).get("/x", "");
  assert.deepEqual([reply.status, reply.error], [401, "HTTP 401 for GET /x"]);
  assert.ok(!gh.read("env").includes(MARKER), "gh uses its own login");
  assert.ok(!gh.read("env").includes("GH_DEBUG"));
  const saved = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  });
  for (const name of names) process.env[name] = MARKER;
  dropTokens();
  for (const name of names) assert.equal(process.env[name], undefined, `${name} stays inherited`);
});
