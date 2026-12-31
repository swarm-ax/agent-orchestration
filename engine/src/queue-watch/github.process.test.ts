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
import { performance } from "node:perf_hooks";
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

/**
 * One read, and what none may do: call gh twice, signal anybody, keep a descriptor, show what GitHub
 * or gh wrote in an error, or return part of an answer as one.
 */
async function read(
  t: TestContext,
  name: string,
  text: string | Buffer,
  end: string,
  sent = '"1"',
) {
  const gh = fakeGh(t, text, 0, `cat "$HOME/reply"; ${end}`);
  const kill = t.mock.method(process, "kill", () => true);
  const reply = await ghTransport(gh.env).get("/x", sent);
  assert.equal(kill.mock.callCount(), 0, name);
  kill.mock.restore();
  assert.equal(gh.read("calls").split("\n").length, 2, name);
  assert.ok(!reply.error.includes(MARKER), name);
  if (reply.status !== 200) assert.equal(reply.body, "", name);
  if (reply.status !== 200 && reply.status !== 304) assert.equal(reply.etag, "", name);
  assert.equal(reply.error === "", [200, 304, 404].includes(reply.status), name);
  return reply;
}
const openFiles = () => readdirSync("/proc/self/fd").length;

void test("cut anywhere or ended in any other way, an answer is not one", async (t) => {
  const before = openFiles();
  const etag = ['ETag: "9"'];
  const answers: [number, string, string, string][] = [
    [200, http("200 OK", etag), '[{"a":1}]', "exit 0"],
    [304, http("304 Not Modified", etag), "", "exit 1"],
    [404, http("404 Not Found", etag), NOTE, "exit 1"],
    [403, http("403 Forbidden", etag), NOTE, "exit 1"],
  ];
  for (const [status, head, body, right] of answers) {
    const whole = head + body;
    const cuts = [0, 9, head.indexOf("\n") + 1, head.length - 2, head.length, whole.length - 1];
    for (const cut of new Set([...cuts, whole.length]))
      for (const end of [
        "exit 0",
        "exit 1",
        "exit 2",
        "exit 4",
        "kill -TERM $$",
        "kill -KILL $$",
      ]) {
        const name = `${status}, ${cut} of ${whole.length} bytes, ${end}`;
        const reply = await read(t, name, whole.slice(0, cut), end);
        const isAnswer = cut === whole.length && end === right;
        assert.equal(reply.status, isAnswer ? status : 0, name);
        if (isAnswer && status === 200) assert.equal(reply.body, body);
      }
  }
  await until("a descriptor stayed open", () => openFiles() <= before);
});

void test("an answer whose content cannot be used is a failed check", async (t) => {
  const ok = (body: string) => http("200 OK", ['ETag: "9"'], body);
  /** The text with a byte that is not UTF-8 in the place of "~". */
  const damaged = (text: string): Buffer => {
    const bytes = Buffer.from(text);
    bytes[bytes.indexOf("~")] = 0xff;
    return bytes;
  };
  const rows: [string, string | Buffer, string, string?][] = [
    ["200 without a body", ok(""), "exit 0"],
    ["200 with a scalar", ok("1"), "exit 0"],
    ["200 with null", ok("null"), "exit 0"],
    ["200 with two documents", ok("[][]"), "exit 0"],
    ["a damaged body", damaged(ok('["~"]')), "exit 0"],
    ["a damaged ETag", damaged(http("200 OK", ['ETag: "~"'], "[]")), "exit 0"],
    ["a damaged ETag of a 304", damaged(http("304 Not Modified", ['ETag: "~"'])), "exit 1"],
    ["a damaged header", damaged(http("200 OK", ["X-Other: ~"], "[]")), "exit 0"],
    ["a damaged reason", damaged(http("200 ~", [], "[]")), "exit 0"],
    ["a damaged header of a 404", damaged(http("404 Not Found", ["X: ~"], NOTE)), "exit 1"],
    ["304 with a body", http("304 Not Modified", [], "[]"), "exit 1"],
    // Its caller has no earlier answer to keep.
    ["304 that nobody asked for", http("304 Not Modified", ['ETag: "9"']), "exit 1", ""],
    ["204", http("204 No Content", [], "{}"), "exit 0"],
    ["301", http("301 Moved", [], NOTE), "exit 1"],
    ["500", http("500 Oops", [], NOTE), "exit 1"],
    ["no status", "HTTP/2.0 abc\nA: b\r\n\r\n{}", "exit 0"],
    ["no answer", MARKER, "exit 1"],
  ];
  for (const [name, text, end, sent] of rows)
    assert.equal((await read(t, name, text, end, sent)).status, 0, name);
});

void test("the ETag for the next read is the one of the answer the caller has", async (t) => {
  const etag = async (text: string, end: string) => (await read(t, text, text, end)).etag;
  assert.equal(await etag(http("200 OK", ['ETag: "9"'], "[]"), "exit 0"), '"9"');
  assert.equal(await etag(http("200 OK", [], "[]"), "exit 0"), "");
  assert.equal(await etag(http("304 Not Modified", ['ETag: "9"']), "exit 1"), '"9"');
  assert.equal(await etag(http("304 Not Modified"), "exit 1"), '"1"');
  // What is no ETag could not be sent back.
  for (const value of ["", "9", '"9', '"9" "8"', '"\u0000"', '"\t"']) {
    assert.equal(await etag(http("200 OK", [`ETag: ${value}`], "[]"), "exit 0"), "", value);
    assert.equal(await etag(http("304 Not Modified", [`ETag: ${value}`]), "exit 1"), '"1"', value);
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
    // Cut in its headers: the lines that are whole count.
    [http("429 Too Many Requests", ["Retry-After: 300", "X-Other: 1"]).slice(0, -8), 1, 5],
    [`HTTP/2.0 200 OK\n${spent.join("\r\n")}\r\n`, 0, 10],
    ["HTTP/2.0 429 Too Many Requests\nRetry-After: 9000", 1, 1],
    ["HTTP/2.0 429 Too Ma", 1, undefined],
    ["HTTP/2.0 abc\nRetry-After: 300\r\n\r\n{}", 1, 5],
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
  // Bounded, and over once the folder is gone: a failed assertion leaves nobody waiting.
  const script = `
    (for turn in $(seq 3000); do
      [ -e "$HOME/go" ] && printf ',2]' && break
      [ -d "$HOME" ] || break
      sleep 0.01
    done) &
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
  const wait = ["Retry-After: 300"];
  const gh = fakeGh(t, http("200 OK", wait, "[]"), 0, `sleep 60 &\n${NOTE_PIDS}`);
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
  assert.equal(reply.pauseMs, 300_000, "what it had read asks for a pause");
  assert.equal(kill.mock.callCount(), 0, "gh has exited: its group can be another one");
  kill.mock.restore();
});

void test("past its deadline no answer counts, also when the timer is late", async (t) => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const spent = ["X-Ratelimit-Remaining: 0", `X-Ratelimit-Reset: ${reset}`];
  const rows: [string, number, number][] = [
    [http("200 OK", spent, "[]"), 0, 200],
    [http("304 Not Modified", spent), 1, 304],
    [http("404 Not Found", spent, NOTE), 1, 404],
    [http("429 Too Many Requests", spent, NOTE), 1, 429],
  ];
  const now = performance.now.bind(performance);
  for (const [text, exit, status] of rows)
    for (const [late, expected] of [
      [14_000, status],
      [15_000, 0],
    ] as const) {
      let blocked = 0;
      const clock = t.mock.method(performance, "now", () => now() + blocked);
      const pending = ghTransport(fakeGh(t, text, exit).env).get("/x", '"1"');
      blocked = late;
      const reply = await pending;
      clock.mock.restore();
      assert.equal(reply.status, expected, `${status} after ${late} ms`);
      if (expected === 0) assert.deepEqual([reply.error, reply.etag], ["gh api timed out", ""]);
      assert.equal(Math.ceil((reply.pauseMs ?? 0) / MINUTE), 10, "its headers count all the same");
    }
});

void test("an endless answer is cut at the cap, and gh with it", async (t) => {
  const script = 'echo $$ > "$HOME/pids"; cat "$HOME/reply"; exec cat /dev/zero';
  const gh = fakeGh(t, http("200 OK", ["Retry-After: 300"]), 0, script);
  const reply = await ghTransport(gh.env).get("/x", "");
  assert.deepEqual([reply.status, reply.body], [0, ""]);
  assert.match(reply.error, pythonRegex("^answer over 33554432 bytes "));
  assert.equal(reply.pauseMs, 300_000);
  await until("gh outlived the cap", () => ended(Number(gh.read("pids"))));
});

void test("a gh that cannot start is a failed check and leaves no descriptor", async (t) => {
  const { env } = fakeGh(t, "");
  const before = openFiles();
  for (const [name, broken] of [
    ["ENOENT", { PATH: "/nonexistent" }],
    ["E2BIG", { ...env, LARGE: "x".repeat(200_000) }],
  ] as const) {
    const reply = await ghTransport(broken).get("/x", "");
    assert.deepEqual([reply.status, reply.pauseMs], [0, 0], name);
    assert.match(reply.error, pythonRegex(`^cannot run gh \\(${name}\\); action: `));
  }
  await until("a descriptor stayed open", () => openFiles() <= before);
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

void test("gh writes its headers plain, whatever the environment asks for", async (t) => {
  // As gh does with either variable, also into a pipe.
  const color = `if [ -n "$CLICOLOR_FORCE$GH_FORCE_TTY" ]; then
    printf 'HTTP/2.0 200 OK\\n\\033[1;34mEtag\\033[m: "9"\\r\\n\\033[1;34mRetry-After\\033[m: 300\\r\\n\\r\\n[]'
    exit 0
  fi`;
  const gh = fakeGh(t, http("200 OK", ['Etag: "9"', "Retry-After: 300"], "[]"), 0, color);
  for (const name of ["CLICOLOR_FORCE", "GH_FORCE_TTY"]) {
    const reply = await ghTransport({ ...gh.env, [name]: "1" }).get("/x", "");
    assert.deepEqual([reply.status, reply.etag, reply.pauseMs], [200, '"9"', 300_000], name);
  }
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
