import assert from "node:assert/strict";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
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

/** A `gh` that records its arguments and environment and answers what `reply` holds. */
function fakeGh(t: TestContext, reply: string, exit = 0, before = "") {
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
  return { home, env, read: (name: string) => readFileSync(file(name), "utf8") };
}

const until = async (failure: string, done: () => boolean) => {
  for (let turn = 0; !done(); turn++) {
    assert.ok(turn < 3_000_000, failure);
    await new Promise((next) => setImmediate(next));
  }
};
const ended = (pid: number) => {
  const stat = `/proc/${pid}/stat`;
  return !existsSync(stat) || readFileSync(stat, "utf8").includes(") Z ");
};

const http = (status: string, headers: string[] = [], body = "") =>
  `HTTP/2.0 ${status}\n${["Server: github.com", ...headers].map((line) => `${line}\r\n`).join("")}\r\n${body}`;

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
  const gh = fakeGh(t, http("200 OK", ['ETag: W/"é"'], '[{"a":"ñ\r\n\r\nx"}]'));
  const reply = await ghTransport(gh.env).get("/x", "");
  assert.deepEqual([reply.etag, reply.body], ['W/"é"', '[{"a":"ñ\r\n\r\nx"}]']);
});

void test("refusals say how long to pause and never carry what GitHub or gh wrote", async (t) => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const cases: [string, number, number | undefined][] = [
    [http("401 Unauthorized", [], MARKER), 1, 0],
    [http("429 Too Many Requests", ["Retry-After: 120"], MARKER), 1, 120_000],
    [http("403 Forbidden", [], `secondary rate limit ${MARKER}`), 1, 60_000],
    [http("429 Too Many Requests", [], MARKER), 1, 60_000],
    [http("429 Too Many Requests", ["Retry-After: 1"], MARKER), 1, 60_000],
    [http("429 Too Many Requests", ["Retry-After: soon"], MARKER), 1, 60_000],
    [
      http("429 Too Many Requests", ["X-Ratelimit-Remaining: 0", "X-Ratelimit-Reset: invalid"]),
      1,
      60_000,
    ],
    [http("403 Forbidden", ["X-Ratelimit-Remaining: 0", "X-Ratelimit-Reset: invalid"]), 1, 60_000],
    [http("403 Forbidden", [], MARKER), 1, undefined],
    [http("500 Oops", [], MARKER), 1, undefined],
    ["", 4, 0],
    [MARKER, 1, undefined],
  ];
  for (const [text, exit, pauseMs] of cases) {
    const reply = await ghTransport(fakeGh(t, text, exit).env).get("/x", "");
    assert.equal(reply.pauseMs, pauseMs, text);
    assert.ok(reply.error !== "" && !reply.error.includes(MARKER), reply.error);
  }
  const headers = ["X-Ratelimit-Remaining: 0", `X-Ratelimit-Reset: ${reset}`];
  const limited = await ghTransport(fakeGh(t, http("403 Forbidden", headers), 1).env).get("/x", "");
  assert.ok((limited.pauseMs ?? 0) > 590_000 && (limited.pauseMs ?? 0) <= 600_000);
});

void test("without gh it names the action; a stop does not wait for the answer", async (t) => {
  const absent = await ghTransport({ PATH: "/nonexistent" }).get("/x", "");
  assert.match(absent.error, pythonRegex("^cannot run gh; action: "));
  const script = 'sleep 60 & echo $! > "$HOME/tmp"; mv "$HOME/tmp" "$HOME/child"; wait';
  const gh = fakeGh(t, "", 0, script);
  const slow = ghTransport(gh.env);
  const pending = slow.get("/x", "");
  await until("gh did not start", () => existsSync(join(gh.home, "child")));
  slow.cancel();
  assert.equal((await pending).error, "stopping");
  // The child of a wrapper ends too: it would hold the pipe, and with it the service.
  await until("gh outlived the stop", () => ended(Number(gh.read("child"))));
});

void test("a stop after the answer signals nobody: the group's number may be reused", async (t) => {
  const kill = t.mock.method(process, "kill", () => true);
  const transport = ghTransport(fakeGh(t, http("200 OK", [], "[]")).env);
  assert.equal((await transport.get("/x", "")).status, 200);
  transport.cancel();
  assert.deepEqual(
    kill.mock.calls.map((call) => call.arguments),
    [],
  );
});

void test("a stop between the exit of gh and the end of its output signals nobody", async (t) => {
  const script = 'sleep 60 & echo "$$ $!" > "$HOME/tmp"; mv "$HOME/tmp" "$HOME/pids"';
  const gh = fakeGh(t, http("200 OK", [], "[]"), 0, script);
  const transport = ghTransport(gh.env);
  const pending = transport.get("/x", "");
  await until("gh did not start", () => existsSync(join(gh.home, "pids")));
  const [leader = 0, holder = 0] = gh.read("pids").split(" ").map(Number);
  t.after(() => process.kill(holder, "SIGKILL"));
  await until("gh did not exit", () => !existsSync(`/proc/${leader}`));
  await new Promise((next) => setImmediate(next));
  const kill = t.mock.method(process, "kill", () => true);
  transport.cancel();
  assert.equal((await pending).error, "stopping");
  assert.equal(kill.mock.callCount(), 0);
  kill.mock.restore();
});

void test("one stop ends every request in flight, also after another one ended", async (t) => {
  const script =
    'case $* in */slow*) echo $$ > "$HOME/tmp$$"; mv "$HOME/tmp$$" "$HOME/${*##*/}"; exec sleep 60;; esac';
  const gh = fakeGh(t, http("200 OK", [], "[]"), 0, script);
  const transport = ghTransport(gh.env);
  const names = ["slow1", "slow2", "slow3"];
  const slow = names.map((name) => transport.get(`/${name}`, ""));
  await until("gh did not start", () => names.every((name) => existsSync(join(gh.home, name))));
  assert.equal((await transport.get("/fast", "")).status, 200);
  transport.cancel();
  for (const reply of await Promise.all(slow)) assert.equal(reply.error, "stopping");
  for (const name of names)
    await until(`${name} outlived the stop`, () => ended(Number(gh.read(name))));
});

void test("no inherited token reaches gh or an error, and none stays in this process", async (t) => {
  const names = ["GH_TOKEN", "GITHUB_TOKEN", "GH_ENTERPRISE_TOKEN", "GITHUB_ENTERPRISE_TOKEN"];
  const tokens = Object.fromEntries(names.map((name) => [name, `${MARKER}\nsecond line`]));
  for (const text of [http("401 Unauthorized", [], MARKER), http("500 Oops", [], MARKER)]) {
    const gh = fakeGh(t, text, 1);
    const reply = await ghTransport({ ...gh.env, ...tokens, GH_DEBUG: "api" }).get("/x", "");
    assert.ok(!reply.error.includes(MARKER), reply.error);
    assert.ok(!gh.read("env").includes(MARKER), "gh uses its own login");
    assert.ok(!gh.read("env").includes("GH_DEBUG"));
  }
  const saved = names.map((name) => [name, process.env[name]] as const);
  t.after(() => {
    for (const [name, value] of saved) if (value !== undefined) process.env[name] = value;
  });
  for (const name of names) process.env[name] = MARKER;
  dropTokens();
  for (const name of names) assert.equal(process.env[name], undefined, `${name} stays inherited`);
});
