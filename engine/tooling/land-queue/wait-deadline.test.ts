import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer } from "node:http";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../process-timeout.fixture.ts";
import { runCli } from "./cli.ts";
import { createGitHub, WaitDeadlineError } from "./github.ts";
import {
  COMMENTS,
  events,
  failure,
  HEAD,
  merged,
  pull,
  queued,
  setup,
  unqueued,
} from "./wait-fixture.ts";

void test("the CLI process distinguishes closed pulls from argument and API failures", () => {
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const run = (body: unknown, status: number, args: string[]) => {
    const source = `globalThis.fetch = async () => Response.json(${JSON.stringify(body)}, { status: ${status} });`;
    return spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(source)}`, cli, "wait", ...args],
      {
        encoding: "utf8",
        timeout: PROCESS_HANG_TIMEOUT_MS,
        env: { ...process.env, GH_TOKEN: "fixture", GITHUB_REPOSITORY: "o/r" },
      },
    );
  };
  const invalid = run({}, 404, ["0"]);
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /usage:.*closed=5/su);
  const denied = run({}, 404, ["5"]);
  assert.equal(denied.status, 2);
  assert.match(denied.stderr, /failed \(404\)/u);
  const closed = run(pull(5, { state: "closed" }), 200, ["5"]);
  assert.equal(closed.status, 5);
  assert.equal(closed.stdout.trim(), `closed: #5 head=${HEAD}`);
});

void test("wait polls once at the timeout boundary for confirmed outcomes", async () => {
  const waiter = setup((_, __, now) => pull(5, now ? merged : {}));
  assert.equal(await waiter.run("5", "--timeout", "1"), 0);
  assert.deepEqual(waiter.sleeps, [750]);
  assert.equal(waiter.reads.length, 2);
});

const rateLimited = () =>
  Response.json(
    {},
    {
      status: 403,
      headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "600" },
    },
  );
void test("retryable REST errors respect the wait budget", async () => {
  for (const failureResponse of [
    rateLimited,
    () =>
      Response.json(
        {},
        {
          status: 503,
          headers: { "retry-after": "120" },
        },
      ),
  ]) {
    const waiter = setup(failureResponse);
    assert.equal(await waiter.run("5", "--timeout", "10"), 8);
    assert.deepEqual(waiter.sleeps, [10_000]);
    assert.equal(waiter.reads.length, 1);
  }
});

void test("in-flight REST reads use the command deadline for their abort signal", async (t) => {
  const signal = AbortSignal.abort();
  const timeout = t.mock.method(AbortSignal, "timeout", () => signal);
  const waiter = setup(() => assert.fail("aborted transport answered"));
  assert.equal(await waiter.run("5", "--timeout", "1"), 8);
  assert.deepEqual(waiter.reads, []);
  assert.ok(timeout.mock.calls.length > 0);
  assert.equal(timeout.mock.calls[0]?.arguments[0], 1000);
});

void test("a long-running wait survives a 600-second primary limit", async () => {
  for (const args of [[], ["--timeout", "601"]]) {
    const waiter = setup((_, __, now) => (now < 600_000 ? rateLimited() : pull(5, merged)));
    assert.equal(await waiter.run("5", ...args), 0);
    assert.deepEqual(waiter.sleeps, [600_000]);
    assert.equal(waiter.reads.length, 2);
  }
});

void test("an unretryable error cancels other in-flight reads", async () => {
  let aborted = false;
  const waiter = setup((path, _, __, init) => {
    if (path === "/pulls/6") return Response.json({}, { status: 401 });
    return new Promise<Response>((resolve) => {
      init.signal?.addEventListener(
        "abort",
        () => {
          aborted = true;
          resolve(Response.json(pull(5)));
        },
        { once: true },
      );
    });
  });
  await assert.rejects(waiter.run("5", "6"), /failed \(401\)/u);
  assert.equal(aborted, true);
  assert.deepEqual(waiter.sleeps, []);
});

void test("an expired REST window refuses to invoke the transport", async () => {
  const waiter = setup(() => pull(5, merged));
  const signal = new AbortController().signal;
  for (const deadline of [0, -1]) {
    await assert.rejects(waiter.github.pullStatusRest(5, { deadline, signal }), WaitDeadlineError);
  }
  assert.deepEqual(waiter.reads, []);
});

void test(
  "real HTTP reads can confirm outcomes near the wait deadline",
  { concurrency: true },
  async (t) => {
    const cases = [
      {
        name: "final poll confirms a merge",
        code: 0,
        outcome: "merged",
        answer: (_path: string, changed: boolean) => pull(5, changed ? merged : {}),
        expectedReads: ["/pulls/5", "/pulls/5"],
      },
      {
        name: "truncated grace confirms an ejection",
        code: 1,
        outcome: "ejected",
        answer: (path: string, changed: boolean) => {
          if (path === COMMENTS) return changed ? [failure()] : [];
          if (path === events()) return [queued()];
          return pull(5, unqueued);
        },
        expectedReads: ["/pulls/5", events(), COMMENTS, "/pulls/5", events(), COMMENTS],
      },
    ];
    await Promise.all(
      cases.map((scenario) =>
        t.test(scenario.name, async (subtest) => {
          const reads: string[] = [];
          const lines: string[] = [];
          let changedAt: number | undefined;
          const server = createServer((req, res) => {
            const path = req.url?.replace(/^\/repos\/o\/r/u, "") ?? "";
            reads.push(path);
            changedAt ??= Date.now() + 400;
            const body = scenario.answer(path, Date.now() >= changedAt);
            void setTimeout(15).then(() => {
              res.writeHead(200, { "content-type": "application/json" });
              res.end(JSON.stringify(body));
            });
          });
          const portReady = once(server, "listening");
          server.listen(0, "127.0.0.1");
          subtest.after(async () => {
            const closed = once(server, "close");
            server.close();
            server.closeAllConnections();
            await closed;
          });
          await portReady;
          const address = server.address();
          assert.ok(address !== null && typeof address === "object");
          const base = `http://127.0.0.1:${address.port}`;
          const github = createGitHub({
            repo: "o/r",
            token: "test-token",
            transport: (url, init) => {
              const { pathname, search } = new URL(url);
              return fetch(`${base}${pathname}${search}`, init);
            },
          });
          const code = await runCli(["wait", "5", "--timeout", "1"], {
            env: {},
            github,
            repo: "o/r",
            graceMs: 1200,
            out: (line) => void lines.push(line),
          });
          assert.equal(code, scenario.code);
          assert.match(lines[0] ?? "", new RegExp(`^${scenario.outcome}:`, "u"));
          assert.deepEqual(reads, scenario.expectedReads);
        }),
      ),
    );
  },
);
