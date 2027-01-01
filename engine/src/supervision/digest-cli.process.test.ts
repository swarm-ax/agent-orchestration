// `node src/supervision/entry.ts supervise digest` as a process: an assets path or a read mark that
// is a FIFO is refused instead of blocking, and a reader that closes stdout (EPIPE) gets one error line, exit 0,
// no stack trace, and the read mark stays where it was.

import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));
const NOW = "2026-12-21T10:00:00Z";
const MARK = ".supervision.digest-read.json";

function home() {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-digest-"));
  const plans = join(root, "plans");
  mkdirSync(plans);
  const assets = join(root, "assets.yaml");
  writeFileSync(
    assets,
    "preferences:\n  tick:\n    sources: local\n  fleet:\n    supervisor: on\n",
  );
  writeFileSync(
    join(plans, "p.md"),
    "# p\n\n## Current state\n\n- Owner thread: coord-a\n\n| ID | Item | State | Needs owner | Threads |\n| --- | --- | --- | --- | --- |\n| I1 | work | in progress | no | worker-1 |\n",
  );
  const thread = { id: "worker-1", status: "idle", last_run_outcome: "failed" };
  writeFileSync(
    join(plans, ".conversations.snapshot.json"),
    JSON.stringify({
      threads: [{ ...thread, last_activity_at: "2026-12-21T09:55:00Z" }],
      observed_at: NOW,
    }),
  );
  const keys = { '["p","I1","worker-1"]': ["failed", 1, NOW] };
  writeFileSync(
    join(plans, ".supervision.cursor.json"),
    JSON.stringify({ v: 1, epoch: "0123456789abcdef", cursor: 1, keys }) + "\n",
  );
  return { root, plans, assets };
}

const env = (root: string) => ({ PATH: process.env.PATH ?? "", HOME: root });

void test("an assets path that is a FIFO is one error line with exit 0, never a hang", () => {
  const { root, plans } = home();
  const fifo = join(root, "fifo.yaml");
  execFileSync("mkfifo", [fifo]);
  const linked = join(root, "linked.yaml");
  symlinkSync(fifo, linked);
  for (const assets of [fifo, linked]) {
    const run = spawnSync(
      process.execPath,
      [entry, "supervise", "digest", "--assets", assets, "--now", NOW],
      { encoding: "utf8", env: env(root), cwd: root, timeout: PROCESS_HANG_TIMEOUT_MS },
    );
    assert.equal(run.signal, null, `${assets}: the digest blocked on the FIFO`);
    assert.equal(run.status, 0);
    assert.equal(run.stdout, "");
    assert.equal(run.stderr.split("\n").filter(Boolean).length, 1, run.stderr);
    assert.ok(run.stderr.startsWith("error: 1 problem(s); action: "), run.stderr);
  }
  assert.ok(!existsSync(join(plans, MARK)));
});

void test("a read mark that is a FIFO is unreadable and kept, never waited on (case M11)", () => {
  const { root, plans, assets } = home();
  execFileSync("mkfifo", [join(plans, MARK)]);
  const run = spawnSync(
    process.execPath,
    [entry, "supervise", "digest", "--assets", assets, "--now", NOW],
    { encoding: "utf8", env: env(root), cwd: root, timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(run.signal, null, "the digest blocked on the FIFO mark");
  assert.equal(run.status, 0, run.stderr);
  const doc = JSON.parse(run.stdout) as { cursor_reset: boolean; items: { new: boolean }[] };
  assert.deepEqual([doc.cursor_reset, doc.items.map((item) => item.new)], [true, [true]]);
  assert.ok(run.stderr.includes("every exception shows as new"), run.stderr);
  assert.ok(run.stderr.includes("could not write the digest read mark"), run.stderr);
  assert.ok(lstatSync(join(plans, MARK)).isFIFO(), "the FIFO stays");
});

void test("a symlinked assets.yaml that names a regular file still loads", () => {
  const { root, assets } = home();
  const linked = join(root, "linked.yaml");
  symlinkSync(assets, linked);
  const run = spawnSync(
    process.execPath,
    [entry, "supervise", "digest", "--assets", linked, "--now", NOW],
    { encoding: "utf8", env: env(root), cwd: root, timeout: PROCESS_HANG_TIMEOUT_MS },
  );
  assert.equal(run.status, 0, run.stderr);
  assert.equal((JSON.parse(run.stdout) as { items: unknown[] }).items.length, 1);
});

void test("a closed stdout (EPIPE) is one error line, exit 0, no stack, and the mark stays", () => {
  const { root, plans, assets } = home();
  const err = join(root, "stderr.txt");
  const status = join(root, "status.txt");
  const argv = [process.execPath, entry, "supervise", "digest", "--assets", assets, "--now", NOW];
  // The reader closes its end before the digest starts, so the digest's write fails with EPIPE.
  const script = `{ "$@" 2>"${err}"; echo $? >"${status}"; } | (exec 0<&-; sleep 1)`;
  spawnSync("sh", ["-c", script, "sh", ...argv], {
    env: env(root),
    cwd: root,
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  const lines = readFileSync(err, "utf8").split("\n").filter(Boolean);
  assert.equal(readFileSync(status, "utf8").trim(), "0", lines.join("\n"));
  assert.equal(lines.length, 1, lines.join("\n"));
  assert.ok((lines[0] ?? "").startsWith("error: 1 problem(s); action: "), lines[0]);
  assert.ok((lines[0] ?? "").includes("EPIPE"), lines[0]);
  assert.ok(!existsSync(join(plans, MARK)), "an undelivered digest never moves the mark");
});
