import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import { fixture } from "./service.fixture.ts";
import { addWatch, readRecords } from "./store.ts";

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

void test(
  "daemon deduplicates 404 warnings by watch id across 500 cycles and re-registration",
  { timeout: 8000 },
  async (t) => {
    const f = fixture(t, "exit 99");
    const daemonUrl = new URL("./daemon.ts", import.meta.url).href;
    const storeUrl = new URL("./store.ts", import.meta.url).href;
    const script = `
      import { serve } from ${JSON.stringify(daemonUrl)};
      import { addWatch } from ${JSON.stringify(storeUrl)};
      const dir = process.argv[1];
      const watch = { repo: "o/r", pr: 1, head: "a".repeat(40), thread: "t1", labels: ["land"], inspect: "" };
      addWatch(dir, watch, Date.now());
      let step = 0, seen = 0;
      const counts = { initial: -1, after500: -1, afterReregister: -1 };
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
            if (step === 2) { counts.initial = seen; return { status: 500, body: "", etag: "", error: "boom", pauseMs: undefined }; }
            if (step === 4) { counts.after500 = seen; addWatch(dir, watch, Date.now()); }
            if (step >= 6) { counts.afterReregister = seen; process.kill(process.pid, "SIGTERM"); }
            return { status: 200, body: "[]", etag: '"e"', error: "", pauseMs: undefined };
          }
          return { status: 404, body: "{}", etag: "", error: "", pauseMs: undefined };
        },
      };
      const exitCode = await serve(dir, github, 20, false, { HOME: process.env.HOME });
      process.stdout.write(JSON.stringify(counts) + "\\n");
      process.exitCode = exitCode;
    `;
    const stdout: string[] = [];
    const stderr: string[] = [];
    const child = spawn(process.execPath, ["--input-type=module", "--eval", script, f.dir], {
      env: f.env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    child.stdout.on("data", (chunk: Buffer) => stdout.push(chunk.toString("utf8")));
    child.stderr.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
    t.after(() => {
      child.kill("SIGKILL");
    });
    assert.deepEqual(await once(child, "close"), [0, null]);
    const observed = JSON.parse(stdout.join("").trim()) as unknown;
    assert.deepEqual(observed, { initial: 1, after500: 1, afterReregister: 2 });
    const warnings = stderr
      .join("")
      .split("\n")
      .filter((line) => line.startsWith("warning: queue-watch o/r#1 not found on GitHub"));
    assert.equal(warnings.length, 2, stderr.join(""));
  },
);
