import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { CLI, fixture, until } from "./service.fixture.ts";
import { addWatch, endWatch, readRecords, tryLock } from "./store.ts";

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

// Route                        Answer                      Defers / must never happen
// Off or missing executable    Watch as before             Pending unchanged, no delivery reads
// Executable, missing database  Visible hold                Keep pending; resolve next cycle
// Question during forge read    Visible hold                Fake CLI receives nothing
// Send refuses                  Back off this notice        Watch other PRs; no delivered record
// Send accepts                  Commit acknowledgement      Never acknowledge before exit 0
// Skill replaced during send    Finish and exit 0            No second send from old version

const PREFIX = "orchestration_v2_projection_";
const GH_DELIVERY = GH_CLOSED.replace(JSON.stringify(PR), JSON.stringify({ ...PR, merged: false }));

function deliveryFixture(t: TestContext, script = 'cat >"$HOME/sent"') {
  const f = fixture(t, GH_DELIVERY);
  f.env.T3CODE_HOME = "~/custom";
  const assets = join(f.home, "assets.yaml");
  f.env.AGENT_ORCHESTRATION_ASSETS = assets;
  const t3 = join(f.home, "custom", "runtime");
  const executable = join(t3, "versions", "1", "t3");
  mkdirSync(join(t3, "versions", "1"), { recursive: true });
  writeFileSync(executable, "#!/bin/sh\n" + script, { mode: 0o755 });
  const active = join(t3, "service-state.json");
  writeFileSync(active, '{"activeVersion":"1"}');
  const detected = Date.now() - 60_000;
  const watch = addWatch(f.dir, { ...WATCH, head: HEAD }, detected);
  endWatch(f.dir, watch, { outcome: "closed", url: "" }, detected);
  const database = join(f.home, "custom", "userdata", "statev2.sqlite");
  const enable = () => writeFileSync(assets, "preferences:\n  queue_watch:\n    delivery: t3\n");
  const createDatabase = (question: boolean, version = 2) => {
    mkdirSync(join(database, ".."), { recursive: true });
    const db = new DatabaseSync(database);
    try {
      db.exec(`
        CREATE TABLE ${PREFIX}metadata(projection_name TEXT, schema_version INTEGER);
        INSERT INTO ${PREFIX}metadata VALUES ('thread-projections',${version});
        CREATE TABLE ${PREFIX}threads(thread_id TEXT, archived_at TEXT, deleted_at TEXT);
        INSERT INTO ${PREFIX}threads VALUES ('${WATCH.thread}',NULL,NULL);
        CREATE TABLE ${PREFIX}runtime_requests(thread_id TEXT, kind TEXT, status TEXT);
        ${question ? `INSERT INTO ${PREFIX}runtime_requests VALUES ('${WATCH.thread}','user_input','pending');` : ""}
      `);
    } finally {
      db.close();
    }
  };
  return {
    ...f,
    active,
    enable,
    createDatabase,
    sent: join(f.home, "sent"),
    record: () => readRecords(f.dir)[0]?.record,
  };
}

void test("delivery opts in, holds without a database or during a question, and records true", (t) => {
  const f = deliveryFixture(t);
  const check = () => {
    const run = f.run(["serve", "--once"]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(run.stderr, "");
  };
  check();
  assert.equal(f.record()?.pending[0]?.held, undefined);
  f.enable();
  check();
  assert.equal(f.record()?.pending[0]?.held?.reason, "snapshot-unreadable");
  f.createDatabase(true);
  check();
  assert.equal(f.record()?.pending[0]?.held?.reason, "question");
  assert.equal(existsSync(f.sent), false);
  rmSync(join(f.home, "custom", "userdata"), { recursive: true });
  f.createDatabase(false);
  check();
  assert.equal(
    readFileSync(f.sent, "utf8").split("\n")[0],
    "Automatic tool notice. This answers no question.",
  );
  assert.equal(f.record()?.pending.length, 0);
  assert.equal(f.record()?.delivered.length, 1);
  rmSync(f.sent);
  check();
  assert.equal(existsSync(f.sent), false);
});

for (const [cut, write, after, priorSend, repeat] of [
  ["before intent", 1, false, false, false],
  ["after intent before send", 1, true, false, true],
  ["after send before mark", 2, false, true, true],
  ["during mark after rename", 2, true, true, false],
] as const) {
  void test(`restart ${cut} preserves delivery and labels only possible repeats`, (t) => {
    const f = deliveryFixture(t, 'cat >>"$HOME/sent"\nprintf "\\n" >>"$HOME/sent"');
    f.enable();
    f.createDatabase(false);
    const id = f.record()?.pending[0]?.id;
    const preload = join(f.home, "cut.mjs");
    writeFileSync(
      preload,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      let writes = 0;
      const rename = fs.renameSync;
      fs.renameSync = (source, target) => {
        const cut = target.endsWith("o~r~1.json") && ++writes === ${write};
        if (cut && !${after}) process.kill(process.pid, "SIGKILL");
        rename(source, target);
        if (cut && ${after}) process.kill(process.pid, "SIGKILL");
      };
      syncBuiltinESMExports();`,
    );
    const stopped = f.run(["serve", "--once"], CLI, ["--import", preload]);
    assert.equal(stopped.signal, "SIGKILL", stopped.stderr);
    assert.equal(existsSync(f.sent), priorSend);
    assert.equal(f.record()?.pending[0]?.sendIntent === true, repeat);
    const restart = f.run(["serve", "--once"]);
    assert.equal(restart.status, 0, restart.stderr);
    assert.deepEqual(f.record()?.pending, []);
    assert.equal(f.record()?.delivered[0]?.notice.id, id);
    const lines = readFileSync(f.sent, "utf8").split("\n");
    assert.equal(
      lines.filter((line) => line.startsWith("Possible repeat:")).length,
      Number(repeat),
    );
    const keys = lines.filter((line) => line.startsWith("Fact key: "));
    assert.equal(keys.length, priorSend && repeat ? 2 : 1);
    assert.equal(new Set(keys).size, 1);
    assert.equal(keys[0]?.includes(id ?? "missing-id"), true);
  });
}

void test("an intent write failure is visible and retries without losing the notice", (t) => {
  const f = deliveryFixture(t);
  f.enable();
  f.createDatabase(false);
  const id = f.record()?.pending[0]?.id;
  const preload = join(f.home, "write-failure.mjs");
  writeFileSync(
    preload,
    `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    fs.renameSync = (source, target) => {
      if (target.endsWith("o~r~1.json")) throw Object.assign(new Error(), { code: "EACCES" });
      rename(source, target);
    };
    syncBuiltinESMExports();`,
  );
  const failed = f.run(["serve", "--once"], CLI, ["--import", preload]);
  assert.ok(failed.stderr.includes("queue notice send intent unavailable"), failed.stderr);
  assert.equal(existsSync(f.sent), false);
  assert.equal(f.record()?.pending[0]?.id, id);
  assert.equal(f.record()?.pending[0]?.sendIntent, undefined);
  assert.equal(f.run(["serve", "--once"]).status, 0);
  assert.equal(f.record()?.delivered[0]?.notice.id, id);
});

void test("one service pass sends one message with both ready PRs to the same thread", (t) => {
  const f = deliveryFixture(t, 'cat >>"$HOME/sent"\nprintf "\\n" >>"$HOME/sent"');
  const detected = Date.now() - 60_000;
  const watch = addWatch(f.dir, { ...WATCH, pr: 2, head: HEAD }, detected);
  assert.equal(endWatch(f.dir, watch, { outcome: "closed", url: "" }, detected), true);
  const secondPull = JSON.stringify({ ...PR, number: 2, merged: false });
  const gh = GH_DELIVERY.replace(";; *)", `;; */pulls/2*) body='${secondPull}';; *)`);
  writeFileSync(join(f.home, "gh"), `#!/bin/sh\n${gh}\n`);
  f.enable();
  f.createDatabase(false);
  const run = f.run(["serve", "--once"]);
  assert.equal(run.status, 0, run.stderr);
  const lines = readFileSync(f.sent, "utf8").split("\n");
  assert.equal(lines.filter((line) => line.startsWith("Automatic tool notice.")).length, 1);
  assert.equal(lines.filter((line) => line.startsWith("Fact key: ")).length, 2);
  const records = readRecords(f.dir);
  assert.equal(records.length, 2);
  assert.ok(
    records.every(({ record }) => record?.pending.length === 0 && record.delivered.length === 1),
  );
});

void test("opted-in delivery with no T3 leaves the notice untouched and stays quiet", (t) => {
  const f = deliveryFixture(t);
  f.enable();
  rmSync(f.active);
  const run = f.run(["serve", "--once"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(run.stderr, "");
  assert.equal(f.record()?.pending[0]?.held, undefined);
  assert.equal(existsSync(f.sent), false);
});

void test("the installed version changes during a send", { timeout: 8000 }, async (t) => {
  const f = deliveryFixture(
    t,
    'cat >"$HOME/sending"\nwhile [ ! -e "$HOME/finish" ]; do sleep 0.05; done\nmv "$HOME/sending" "$HOME/sent"',
  );
  f.enable();
  f.env.AO_SKILL_DIR = f.home;
  const skill = join(f.home, "SKILL.md");
  writeFileSync(skill, '---\nmetadata:\n  version: "1.0.0"\n---\n');
  const stderr: string[] = [];
  const child = f.start(CLI, stderr);
  const exited = once(child, "close");
  await until(() => f.record()?.pending[0]?.held?.reason === "snapshot-unreadable");
  f.createDatabase(false);
  const watchPath = readRecords(f.dir)[0]?.path;
  assert.ok(watchPath !== undefined);
  writeFileSync(watchPath, readFileSync(watchPath));
  await until(() => existsSync(join(f.home, "sending")));
  writeFileSync(skill + ".new", '---\nmetadata:\n  version: "1.0.1"\n---\n');
  renameSync(skill + ".new", skill);
  assert.equal(f.record()?.pending.length, 1);
  writeFileSync(join(f.home, "finish"), "");
  assert.deepEqual(await exited, [0, null]);
  assert.equal(f.record()?.delivered.length, 1);
  assert.equal(
    stderr.join(""),
    "queue-watch: installed skill version changed; exiting for supervisor restart\n",
  );
});

// An idle queue still needs a compatible snapshot before relying on delivery.
void test("idle delivery health requires a real compatible T3 snapshot", (t) => {
  for (const [schema, expected] of [
    [3, "ok"],
    [2, "t3"],
  ] as const) {
    const f = deliveryFixture(t);
    rmSync(join(f.dir, "watches"), { recursive: true });
    f.enable();
    f.createDatabase(false, schema);
    const run = f.run(["serve", "--once"]);
    assert.equal(run.status, 0, run.stderr);
    assert.equal(readFileSync(join(f.dir, "watches", "health"), "utf8"), expected);
  }
});

void test(
  "a new process clears the last service's delivery health before its first forge read",
  { timeout: 8000 },
  async (t) => {
    const f = fixture(
      t,
      'touch "$HOME/checking"\nwhile [ ! -e "$HOME/finish" ]; do sleep 0.05; done',
    );
    addWatch(f.dir, WATCH, Date.now());
    const health = join(f.dir, "watches", "health");
    writeFileSync(health, "t3");
    const child = f.start(CLI);
    const exited = once(child, "exit");
    await until(() => existsSync(join(f.home, "checking")));
    assert.equal(readFileSync(health, "utf8"), "ok");
    writeFileSync(join(f.home, "finish"), "");
    child.kill("SIGTERM");
    assert.deepEqual(await exited, [0, null]);
  },
);

for (const mode of ["off", "no T3"]) {
  void test(
    `a skill update keeps watching when delivery is ${mode}`,
    { timeout: 8000 },
    async (t) => {
      const f = deliveryFixture(t);
      if (mode === "no T3") {
        f.enable();
        rmSync(f.active);
      }
      f.env.AO_SKILL_DIR = f.home;
      const skill = join(f.home, "SKILL.md");
      writeFileSync(skill, '---\nmetadata:\n  version: "1.0.0"\n---\n');
      const child = f.start(CLI);
      const exited = once(child, "exit");
      await until(() => existsSync(join(f.dir, "watches", "health")));
      writeFileSync(skill + ".new", '---\nmetadata:\n  version: "1.0.1"\n---\n');
      renameSync(skill + ".new", skill);
      addWatch(f.dir, { ...WATCH, head: HEAD }, Date.now());
      const watched = until(() => f.record()?.watch === null);
      assert.equal(
        await Promise.race([watched.then(() => "watched"), exited.then(() => "exited")]),
        "watched",
      );
      child.kill("SIGTERM");
      assert.deepEqual(await exited, [0, null]);
      assert.equal(existsSync(f.sent), false);
    },
  );
}

void test(
  "enabling delivery reloads a skill update observed while delivery was off",
  { timeout: 8000 },
  async (t) => {
    const f = deliveryFixture(t);
    f.createDatabase(false);
    f.env.AO_SKILL_DIR = f.home;
    const skill = join(f.home, "SKILL.md");
    writeFileSync(skill, '---\nmetadata:\n  version: "1.0.0"\n---\n');
    const stderr: string[] = [];
    const child = f.start(CLI, stderr);
    const exited = once(child, "close");
    await until(() => existsSync(join(f.dir, "watches", "health")));
    writeFileSync(skill + ".new", '---\nmetadata:\n  version: "1.0.1"\n---\n');
    renameSync(skill + ".new", skill);
    addWatch(f.dir, { ...WATCH, head: HEAD }, Date.now());
    await until(() => f.record()?.watch === null);
    assert.equal(existsSync(f.sent), false);

    f.enable();
    addWatch(f.dir, { ...WATCH, head: HEAD }, Date.now());
    const resumed = until(() => f.record()?.watch === null);
    assert.equal(
      await Promise.race([exited.then(() => "reloaded"), resumed.then(() => "watched")]),
      "reloaded",
    );
    assert.deepEqual(await exited, [0, null]);
    assert.equal(
      stderr.join(""),
      "queue-watch: installed skill version changed; exiting for supervisor restart\n",
    );
    assert.equal(existsSync(f.sent), false);
  },
);

void test(
  "enabling delivery between check and deliver reloads before sending any notice",
  { timeout: 8000 },
  async (t) => {
    const f = deliveryFixture(t);
    f.createDatabase(false);
    f.env.AO_SKILL_DIR = f.home;
    const skill = join(f.home, "SKILL.md");
    writeFileSync(skill, '---\nmetadata:\n  version: "1.0.0"\n---\n');
    const preload = join(f.home, "enable-after-check.mjs");
    writeFileSync(
      preload,
      `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const rename = fs.renameSync;
      let enabled = false;
      fs.renameSync = (source, target) => {
        rename(source, target);
        if (!enabled && String(target).endsWith("o~r~1.json")) {
          enabled = true;
          fs.writeFileSync(${JSON.stringify(f.env.AGENT_ORCHESTRATION_ASSETS)}, "preferences:\\n  queue_watch:\\n    delivery: t3\\n");
        }
      };
      syncBuiltinESMExports();`,
    );
    const stderr: string[] = [];
    const child = f.start(CLI, stderr, ["--import", preload]);
    const exited = once(child, "close");
    await until(() => existsSync(join(f.dir, "watches", "health")));
    writeFileSync(skill + ".new", '---\nmetadata:\n  version: "1.0.1"\n---\n');
    renameSync(skill + ".new", skill);
    addWatch(f.dir, { ...WATCH, head: HEAD }, Date.now());
    assert.deepEqual(await exited, [0, null]);
    assert.equal(
      stderr.join(""),
      "queue-watch: installed skill version changed; exiting for supervisor restart\n",
    );
    assert.equal(existsSync(f.sent), false);
  },
);

void test("a single 404 watch keeps the service healthy while another watch finishes", (t) => {
  const secondPull = JSON.stringify({ ...PR, number: 2 });
  const gh = `case "$*" in
  *state=open*) printf 'HTTP/2.0 200 OK\nETag: "1"\r\n\r\n[]';;
  */pulls/1*) printf 'HTTP/2.0 404 Not Found\r\n\r\n{}'; exit 1;;
  */pulls/2*) printf 'HTTP/2.0 200 OK\nETag: "2"\r\n\r\n%s' '${secondPull}';;
esac`;
  const f = fixture(t, gh);
  addWatch(f.dir, { ...WATCH, pr: 1 }, Date.now());
  addWatch(f.dir, { ...WATCH, pr: 2 }, Date.now());
  const run = f.run(["serve", "--once"]);
  assert.equal(run.status, 0, run.stderr);
  assert.equal(readFileSync(join(f.dir, "watches", "health"), "utf8"), "ok");
  assert.ok(run.stderr.includes("warning: queue-watch o/r#1 not found on GitHub"), run.stderr);
  const records = readRecords(f.dir);
  assert.equal(records.find(({ path }) => path.endsWith("o~r~1.json"))?.record?.watch?.pr, 1);
  assert.equal(
    records.find(({ path }) => path.endsWith("o~r~2.json"))?.record?.pending[0]?.outcome,
    "closed",
  );
});

void test("serve refuses to run against a non-temp state dir under NODE_TEST_CONTEXT", (t) => {
  const f = fixture(t, "exit 99");
  const customXdg = "/nonexistent-ao-custom-xdg-serve";
  const result = f.run(["serve", "--once"]);
  assert.equal(result.status, 0, result.stderr);
  const blocked = spawnSync(process.execPath, [CLI, "queue-watch", "serve", "--once"], {
    env: {
      XDG_STATE_HOME: customXdg,
      NODE_TEST_CONTEXT: "child-v8",
      PATH: f.env["PATH"],
    },
    encoding: "utf8",
    timeout: 4000,
  });
  assert.equal(blocked.status, 2, blocked.stderr);
  assert.ok(
    blocked.stderr.includes("refusing to access queue-watch state outside a temporary directory"),
    blocked.stderr,
  );
  assert.equal(existsSync(join(customXdg, "agent-orchestration", "queue-watch")), false);
});

void test(
  "daemon deduplicates 404 warnings by watch id across 500 cycles and re-registration",
  { timeout: 8000 },
  async (t) => {
    const f = fixture(t, "exit 99");
    const daemonUrl = new URL("./daemon.ts", import.meta.url).href;
    const storeUrl = new URL("./store.ts", import.meta.url).href;
    const script = `
      import assert from "node:assert/strict";
      import { serve } from ${JSON.stringify(daemonUrl)};
      import { addWatch } from ${JSON.stringify(storeUrl)};
      const dir = process.argv[1];
      const watch = { repo: "o/r", pr: 1, head: "a".repeat(40), thread: "t1", labels: ["land"], inspect: "" };
      addWatch(dir, watch, Date.now());
      let step = 0, seen = 0;
      const origErr = console.error;
      console.error = (...a) => {
        if (String(a[0] ?? "").startsWith("warning: queue-watch o/r#1 not found on GitHub")) seen++;
        origErr(...a);
      };
      const github = {
        cancel() {},
        async get(path) {
          if (path.includes("state=open")) {
            step++;
            if (step === 2) { assert.equal(seen, 1, "initial 404"); return { status: 500, body: "", etag: "", error: "boom", pauseMs: undefined }; }
            if (step === 4) { assert.equal(seen, 1, "no dup after 500"); addWatch(dir, watch, Date.now()); }
            if (step >= 6) { assert.equal(seen, 2, "fresh warning for W2"); process.kill(process.pid, "SIGTERM"); }
            return { status: 200, body: "[]", etag: '"e"', error: "", pauseMs: undefined };
          }
          return { status: 404, body: "{}", etag: "", error: "", pauseMs: undefined };
        },
      };
      process.exitCode = await serve(dir, github, 20, false, { HOME: process.env.HOME });
    `;
    const stderr: string[] = [];
    const child = spawn(process.execPath, ["--input-type=module", "--eval", script, f.dir], {
      env: f.env,
      stdio: ["ignore", "ignore", "pipe"],
    });
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
    t.after(() => {
      child.kill("SIGKILL");
    });
    assert.deepEqual(await once(child, "close"), [0, null]);
    const warnings = stderr
      .join("")
      .split("\n")
      .filter((line) => line.startsWith("warning: queue-watch o/r#1 not found on GitHub"));
    assert.equal(warnings.length, 2, stderr.join(""));
  },
);
