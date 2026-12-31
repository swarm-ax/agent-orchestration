import assert from "node:assert/strict";
import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { runCli } from "./cli.ts";
import { HEAD, merged, OLD, pull, setup, unqueued } from "./wait-fixture.ts";
import { saveHealth, watchHome } from "./watch-fixture.ts";
import { unwatchPull, watchPull } from "./watch-hooks.ts";

type Stored = { id: string; thread: string; head: string; inspect: string; exitedAt?: string };

function fixture(t: TestContext, running = true) {
  const { home, dir, names } = watchHome(t, running);
  const warnings: string[] = [];
  t.mock.method(console, "error", (line: string) => void warnings.push(line));
  const hooks = (thread?: string) => ({
    repo: "o/r",
    env: { HOME: home, T3CODE_THREAD_ID: thread },
  });
  const read = (path: string) => JSON.parse(readFileSync(join(dir, path), "utf8")) as Stored;
  return {
    dir,
    warnings,
    hooks,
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
      const deps = { ...hooks(thread), github, sleep: () => Promise.resolve(), graceMs: 0 };
      await runCli(["wait", "5", ...args], { ...deps, out: (line) => void lines.push(line) });
      return lines;
    },
  };
}

void test("nothing is recorded without a thread or a service that reads it", (t) => {
  const f = fixture(t, false);
  watchPull(f.hooks("t1"), 5, HEAD);
  assert.equal(existsSync(f.dir), false, "no service was ever here");
  const day = 86_400_000;
  saveHealth(f.dir, true, new Date(Date.now() - 2 * day));
  watchPull(f.hooks("t1"), 5, HEAD);
  assert.deepEqual(f.names("watches"), [], "the service was retired");
  saveHealth(f.dir, true, new Date(Date.now() - day / 24));
  watchPull(f.hooks(), 5, HEAD);
  assert.deepEqual(f.names("watches"), [], "no thread to notify");
  watchPull(f.hooks("t1"), 5, HEAD);
  assert.equal(f.watch().thread, "t1", "a restart does not lose a registration");
  assert.deepEqual(f.warnings, []);
});

void test("an unhealthy service is reported on stderr with the action", (t) => {
  const f = fixture(t, false);
  saveHealth(f.dir, false, new Date());
  watchPull(f.hooks("t1"), 5, HEAD);
  assert.match(
    f.warnings.join("\n"),
    /unhealthy \(it ended .*action: run orch queue-watch status and keep cli\.ts wait running/u,
  );
});

void test("withdraw drops only the thread's own watch", (t) => {
  const f = fixture(t);
  watchPull(f.hooks("t1"), 5, HEAD);
  unwatchPull(f.hooks("t2"), 5);
  assert.equal(f.watch().thread, "t1");
  unwatchPull(f.hooks("t1"), 5);
  assert.deepEqual(f.names("watches"), []);
});

void test("a wait on an old head leaves the watch of another thread and says nothing for it", async (t) => {
  const f = fixture(t);
  watchPull(f.hooks("t1"), 5, HEAD);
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
  watchPull(f.hooks("t1"), 5, OLD);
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
  watchPull(f.hooks("t1"), 5, HEAD);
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
