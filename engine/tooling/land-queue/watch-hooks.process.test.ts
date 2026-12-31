import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";

const SCRIPT = `
const { runCli } = await import(process.argv[1]);
const pull = { number: 5, headSha: "a".repeat(40), state: "OPEN", merged: false, labels: ["land"] };
let reads = 0;
const github = {
  pullStatusRest: async () =>
    reads++ === 0 ? pull : { ...pull, state: "MERGED", merged: true, mergeCommitSha: "c" },
};
const deps = { repo: "o/r", github, env: process.env, out: console.log, sleep: async () => {} };
process.exitCode = await runCli(["wait", "5", "--json"], deps);
`;

void test("the queue commands work on a Node without SQLite", (t) => {
  const home = mkdtempSync(join(tmpdir(), "ao-queue-watch-"));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const cli = new URL("./cli.ts", import.meta.url).href;
  const flags = ["--no-experimental-sqlite", "--input-type=module", "-e", SCRIPT, cli];
  const env = { PATH: process.env["PATH"], HOME: home, T3CODE_THREAD_ID: "t1" };
  const run = () => spawnSync(process.execPath, flags, { env, encoding: "utf8", timeout: 60_000 });
  const absent = run();
  assert.deepEqual([absent.status, absent.stderr], [0, ""]);
  const dir = join(home, ".local/state/agent-orchestration/queue-watch");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "enabled"), "");
  const enabled = run();
  assert.equal(enabled.status, 0, enabled.stderr);
  assert.equal((JSON.parse(enabled.stdout) as { outcome: string }).outcome, "merged");
  assert.match(enabled.stderr, /^warning: queue-watch did not record #5 .*; action: keep /u);
});
