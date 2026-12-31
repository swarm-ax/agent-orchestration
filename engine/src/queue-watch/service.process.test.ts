import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";

import { addWatch, readRecords, stateDir, tryLock } from "./store.ts";

const CLI = fileURLToPath(new URL("../cli.ts", import.meta.url));
const ENTRIES = [CLI, fileURLToPath(new URL("../native.ts", import.meta.url))];
const HEAD = "a".repeat(40);
const PR = { number: 1, head: { sha: HEAD }, state: "closed", labels: [], html_url: "" };
const WATCH = {
  repo: "o/r",
  pr: 1,
  head: null,
  thread: "private-test-id",
  labels: [],
  inspect: "",
};

function fixture(t: TestContext, gh: string) {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-service-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { HOME: home, PATH: `${home}${delimiter}/usr/bin${delimiter}/bin` };
  const dir = stateDir(env);
  assert.ok(dir !== undefined);
  writeFileSync(join(home, "gh"), `#!/bin/sh\n${gh}\n`, { mode: 0o755 });
  const args = (entry: string, argv: string[]) => [entry, "queue-watch", ...argv];
  const run = (argv: string[], entry = CLI, nodeArgs: string[] = []) =>
    spawnSync(process.execPath, [...nodeArgs, ...args(entry, argv)], {
      env,
      encoding: "utf8",
      timeout: 4000,
    });
  const start = (entry: string) => {
    const child = spawn(process.execPath, args(entry, ["serve"]), { env, stdio: "ignore" });
    t.after(() => {
      child.kill("SIGKILL");
    });
    return child;
  };
  return { home, dir, run, start };
}

async function until(check: () => boolean) {
  for (let i = 0; i < 300 && !check(); i++) await delay(10);
  assert.ok(check(), "service did not reach the expected state");
}

void test("enabled is read without treating the state lock as a running service", (t) => {
  const f = fixture(t, "exit 99");
  assert.ok(f.run(["status"]).stdout.startsWith("queue-watch: not running\n"));
  assert.equal(existsSync(f.dir), false);
  const release = tryLock(join(f.dir, "state.lock"), 0);
  assert.ok(release);
  try {
    assert.ok(f.run(["status"]).stdout.startsWith("queue-watch: not running\n"));
    writeFileSync(join(f.dir, "enabled"), "");
    assert.ok(
      f.run(["status"]).stdout.startsWith("queue-watch: unhealthy (enabled service is stopped)"),
    );
    rmSync(join(f.dir, "enabled"));
    mkdirSync(join(f.dir, "enabled"));
    assert.ok(
      f.run(["status"]).stdout.startsWith("queue-watch: unhealthy (invalid enabled marker)"),
    );
  } finally {
    release();
  }
});

for (const entry of ENTRIES) {
  void test(
    `${entry.split("/").at(-1)} stops despite a descendant holding gh stdout`,
    { timeout: 5000 },
    async (t) => {
      const f = fixture(t, 'sleep 60 &\necho "$$ $!">"$HOME/descendant"\nexit 0');
      addWatch(f.dir, WATCH, Date.now());
      const child = f.start(entry);
      const exited = once(child, "exit");
      const pidFile = join(f.home, "descendant");
      await until(() => existsSync(pidFile) && readFileSync(pidFile, "utf8").trim() !== "");
      const [wrapper, pid = 0] = readFileSync(pidFile, "utf8").trim().split(" ").map(Number);
      assert.ok(pid > 0);
      t.after(() => {
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
        }
      });
      // Wait for the wrapper to exit while its descendant still holds stdout.
      await until(
        () => !readFileSync(`/proc/${pid}/status`, "utf8").includes(`PPid:\t${wrapper}\n`),
      );
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      assert.deepEqual(readRecords(f.dir)[0]?.record?.pending, []);
    },
  );
}

const GH_CLOSED = `case "$*" in *state=open*) body='[]';; *) body='${JSON.stringify(PR)}';; esac
printf 'HTTP/2.0 200 OK\nETag: "1"\r\n\r\n%s' "$body"`;

for (const [cut, expected] of [
  [1, 0],
  [2, 1],
] as const) {
  void test(`restart after durable record write ${cut} retains the adopted head and one notice`, (t) => {
    const f = fixture(t, GH_CLOSED);
    addWatch(f.dir, WATCH, Date.now());
    const preload = join(f.home, "cut.mjs");
    writeFileSync(
      preload,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      let writes = 0;
      const rename = fs.renameSync;
      fs.renameSync = (source, target) => {
        rename(source, target);
        if (target.endsWith("o~r~1.json") && ++writes === ${cut}) process.kill(process.pid, "SIGKILL");
      };
      syncBuiltinESMExports();`,
    );
    const run = f.run(["serve", "--once"], CLI, ["--import", preload]);
    assert.equal(run.signal, "SIGKILL", run.stderr);
    const record = readRecords(f.dir)[0]?.record;
    assert.equal(record?.pending.length, expected);
    if (expected === 0) assert.equal(record.watch?.head, HEAD);
    const restart = f.run(["serve", "--once"]);
    assert.equal(restart.status, 0, restart.stderr);
    const final = readRecords(f.dir)[0]?.record;
    assert.equal(final?.watch, null);
    assert.deepEqual(
      final.pending.map(({ head, outcome }) => [head, outcome]),
      [[HEAD, "closed"]],
    );
    assert.ok(!(restart.stdout + restart.stderr).includes("private-test-id"));
  });
}

void test(
  "an idle service holds a separate lock, then wakes on a registered watch",
  { timeout: 8000 },
  async (t) => {
    const f = fixture(t, GH_CLOSED);
    const child = f.start(CLI);
    const exited = once(child, "exit");
    await until(() => existsSync(join(f.dir, "watches", "health")));
    assert.ok(f.run(["status"]).stdout.startsWith("queue-watch: running\n"));
    const second = f.run(["serve", "--once"]);
    assert.equal(second.status, 2, second.stderr);
    assert.ok(second.stderr.includes("already runs"));
    addWatch(f.dir, WATCH, Date.now());
    await until(() => readRecords(f.dir)[0]?.record?.pending.length === 1);
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
    assert.ok(f.run(["status"]).stdout.startsWith("queue-watch: not running\n"));
  },
);
