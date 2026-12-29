import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { HEAD, merged, pull, setup } from "./wait-fixture.ts";

void test("the CLI process distinguishes closed pulls from argument and API failures", () => {
  const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));
  const run = (body: unknown, status: number, args: string[]) => {
    const source = `globalThis.fetch = async () => Response.json(${JSON.stringify(body)}, { status: ${status} });`;
    return spawnSync(
      process.execPath,
      ["--import", `data:text/javascript,${encodeURIComponent(source)}`, cli, "wait", ...args],
      {
        encoding: "utf8",
        timeout: 5000,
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
  assert.deepEqual(waiter.sleeps, [1000]);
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
  const waiter = setup((_, __, ___, init) => {
    assert.equal(init.signal?.aborted, true);
    throw signal.reason;
  });
  assert.equal(await waiter.run("5", "--timeout", "1"), 8);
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
