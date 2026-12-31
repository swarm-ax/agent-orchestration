import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { enabledPath } from "../../src/queue-watch/state-dir.ts";
import { runCli } from "./cli.ts";
import { HEAD, merged, OLD, pull, setup, unqueued } from "./wait-fixture.ts";
import { holdState, saveHealth, watchHome } from "./watch-fixture.ts";
import * as hooks from "./watch-hooks.ts";

type Caller = Parameters<typeof hooks.watchPull>[0];
const wake = () => Promise.resolve();
const watchPull = (by: Caller, pr: number, head: string) => hooks.watchPull(by, pr, head, wake);
const unwatchPull = (by: Caller, pr: number) => hooks.unwatchPull(by, pr, wake);

type Stored = { id: string; thread: string; head: string; inspect: string; exitedAt?: string };

function fixture(t: TestContext, running = true) {
  const { home, dir, names } = watchHome(t, running);
  const warnings: string[] = [];
  t.mock.method(console, "error", (line: string) => void warnings.push(line));
  const by = (thread?: string) => ({
    repo: "o/r",
    env: { HOME: home, T3CODE_THREAD_ID: thread },
  });
  const read = (path: string) => JSON.parse(readFileSync(join(dir, path), "utf8")) as Stored;
  const f = {
    dir,
    slept: () => {},
    warnings,
    hooks: by,
    names,
    watch: () => read("watches/o__r__5.json"),
    exits: () => names("wait-exited").map((name) => read(`wait-exited/${name}`)),
    /** `wait 5` of one thread, against successive answers for the pull request. */
    async wait(thread: string, states: object[], ...args: string[]) {
      const lines: string[] = [];
      let reads = 0;
      const { github } = setup((path) =>
        path.startsWith("/pulls/")
          ? pull(5, states[Math.min(reads++, states.length - 1)] as Record<string, unknown>)
          : [],
      );
      const deps = { ...by(thread), github, sleep: () => Promise.resolve(f.slept()), graceMs: 0 };
      await runCli(["wait", "5", ...args], { ...deps, out: (line) => void lines.push(line) });
      return lines;
    },
  };
  return f;
}

void test("nothing is recorded without a thread or a service that reads it", async (t) => {
  const f = fixture(t, false);
  await watchPull(f.hooks("t1"), 5, HEAD);
  assert.equal(existsSync(f.dir), false, "no service was ever here");
  saveHealth(f.dir, { stopped: true });
  await watchPull(f.hooks("t1"), 5, HEAD);
  assert.deepEqual(f.names("watches"), [], "it stopped, or was one check, and nobody enabled it");
  writeFileSync(enabledPath(f.dir), "");
  await watchPull(f.hooks(), 5, HEAD);
  assert.deepEqual([f.names("watches"), f.warnings], [[], []], "no thread to notify");
  await watchPull(f.hooks("t1"), 5, HEAD);
  assert.equal(f.watch().thread, "t1", "a restart does not lose a registration");
  assert.match(f.warnings.join("\n"), /unhealthy \(it is enabled but does not run\); action: /u);
});

void test("a single check in progress is no service", async (t) => {
  const f = fixture(t);
  saveHealth(f.dir, { once: true });
  await watchPull(f.hooks("t1"), 5, HEAD);
  assert.deepEqual([f.names("watches"), f.warnings], [[], []]);
});

void test("an unhealthy service is reported on stderr with the action", async (t) => {
  const f = fixture(t, false);
  mkdirSync(f.dir, { recursive: true });
  writeFileSync(enabledPath(f.dir), "");
  saveHealth(f.dir, {});
  await watchPull(f.hooks("t1"), 5, HEAD);
  assert.match(
    f.warnings.join("\n"),
    /unhealthy \(it ended .*action: run orch queue-watch status and keep cli\.ts wait running/u,
  );
});

void test("withdraw drops only the thread's own watch", async (t) => {
  const f = fixture(t);
  await watchPull(f.hooks("t1"), 5, HEAD);
  await unwatchPull(f.hooks("t2"), 5);
  assert.equal(f.watch().thread, "t1");
  await unwatchPull(f.hooks("t1"), 5);
  assert.deepEqual(f.names("watches"), []);
});

void test("a wait on an old head leaves the watch of another thread and says nothing for it", async (t) => {
  const f = fixture(t);
  await watchPull(f.hooks("t1"), 5, HEAD);
  const before = f.watch();
  assert.match((await f.wait("t2", [{}], "--head", OLD)).join("\n"), /^head-changed: #5/u);
  assert.match((await f.wait("t2", [{}, merged])).join("\n"), /^merged: #5/u);
  assert.deepEqual(f.watch(), before);
  assert.deepEqual(f.exits(), []);
  // The owner's own wait on an old head is no proof that it heard about the current one.
  await f.wait("t1", [{}], "--head", OLD);
  assert.deepEqual(f.watch(), before);
  assert.deepEqual(f.exits(), []);
});

void test("a wait does not take over a thread that still has to hear its head changed", async (t) => {
  const f = fixture(t);
  await watchPull(f.hooks("t1"), 5, OLD);
  await f.wait("t2", [{}, merged]);
  assert.deepEqual([f.watch().thread, f.watch().head], ["t1", OLD]);
});

void test("a wait registers the head GitHub shows and ties its exit to that watch", async (t) => {
  const f = fixture(t);
  await f.wait("t1", [merged]);
  assert.deepEqual(f.names("watches"), [], "nothing left to watch");
  await f.wait("t1", [{}, unqueued]);
  const first = f.watch();
  assert.deepEqual([first.thread, first.head], ["t1", HEAD]);
  assert.match(first.inspect, /cli\.ts wait 5 --head a{40}$/u);
  assert.deepEqual(
    f.exits().map(({ id, thread, head }) => [id, thread, head]),
    [[first.id, "t1", HEAD]],
  );
  const moved = { head: { sha: OLD, ref: "feature", repo: { full_name: "o/r" } } };
  await f.wait("t1", [moved, { ...moved, ...merged }]);
  assert.equal(f.watch().head, OLD, "its own watch follows a new head");
  assert.equal(f.exits().length, 2);
});

void test("the exit is recorded although the service ended the watch first", async (t) => {
  const f = fixture(t);
  await watchPull(f.hooks("t1"), 5, HEAD);
  const { id } = f.watch();
  const removing = {
    get labels() {
      rmSync(join(f.dir, "watches/o__r__5.json"), { force: true });
      return [];
    },
  };
  await f.wait("t1", [{}, removing]);
  assert.deepEqual(
    f.exits().map((exit) => exit.id),
    [id],
  );
});

void test("a state that cannot be written never touches the JSON of wait", async (t) => {
  const f = fixture(t);
  rmSync(join(f.dir, "watches"), { recursive: true, force: true });
  writeFileSync(join(f.dir, "watches"), "a file where the folder should be");
  const lines = await f.wait("t1", [{}, merged], "--json");
  assert.equal(lines.length, 1);
  assert.equal((JSON.parse(lines[0] ?? "") as { outcome: string }).outcome, "merged");
  assert.match(f.warnings.join("\n"), /warning: queue-watch did not record #5 .*action: keep/u);
});

void test("a wait registers the head confirmed last, not the one that left the queue", async (t) => {
  const f = fixture(t);
  await watchPull(f.hooks("t1"), 5, HEAD);
  const before = f.watch();
  const old = { head: { sha: OLD, ref: "feature", repo: { full_name: "o/r" } }, ...unqueued };
  await f.wait("t1", [old, {}, merged]);
  assert.deepEqual(f.watch(), before);
  assert.deepEqual(
    f.exits().map(({ id }) => id),
    [before.id],
  );
  // The new head is out of the queue as well: there is nothing to register yet.
  await unwatchPull(f.hooks("t1"), 5);
  await f.wait("t1", [old, unqueued, unqueued]);
  assert.deepEqual(f.names("watches"), []);
});

void test("a wait does not block on a busy state: it registers on its next check", async (t) => {
  const f = fixture(t);
  f.slept = holdState(f.dir);
  await f.wait("t1", [{}, {}, merged]);
  assert.equal(f.watch().thread, "t1");
  assert.deepEqual(f.warnings, []);
});
