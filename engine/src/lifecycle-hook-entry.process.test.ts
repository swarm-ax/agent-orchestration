// `orch hook lifecycle` through the real src/native.ts entry (and the compiled executable when
// ORCH_BIN names one): same output as the direct receiver, one appended row, always exit 0.

import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import test from "node:test";
import type { TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../tooling/process-timeout.fixture.ts";

const entry = join(import.meta.dirname, "native.ts");
const receiver = join(import.meta.dirname, "lifecycle-hook-cli.ts");
const nativeBin = process.env.ORCH_BIN;
const stop = JSON.stringify({ hook_event_name: "Stop", session_id: "entry-1" });
const start = JSON.stringify({ hook_event_name: "SessionStart", session_id: "entry-1" });

function state(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "ao-lifecycle-entry-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env: NodeJS.ProcessEnv = { ...process.env, HOME: dir, XDG_STATE_HOME: join(dir, "state") };
  delete env.AO_LIFECYCLE_EVENTS_PATH;
  delete env.AO_HOOKS;
  return { dir, env, log: join(dir, "state", "agent-orchestration", "lifecycle", "events.ndjson") };
}

function rows(path: string): unknown[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
}

function suite(name: string, command: () => [string, ...string[]]) {
  const hook = (input: string, env: NodeJS.ProcessEnv, args: string[] = []) => {
    const [file, ...prefix] = command();
    return spawnSync(file, [...prefix, "hook", "lifecycle", ...args], {
      input,
      encoding: "utf8",
      env,
    });
  };

  void test(`${name}: matches the direct receiver and appends one row per event`, (t) => {
    const { dir, env, log } = state(t);
    const direct = spawnSync(process.execPath, [receiver], {
      input: start,
      encoding: "utf8",
      env: { ...env, AO_LIFECYCLE_EVENTS_PATH: join(dir, "direct.ndjson") },
    });
    const first = hook(start, env);
    assert.equal(first.status, 0);
    assert.equal(first.stdout, direct.stdout);
    assert.equal(hook(stop, env, ["--harness", "claude"]).status, 0);
    const written = rows(log) as { kind: string; session_id: string }[];
    assert.deepEqual(written[0], (JSON.parse(first.stdout) as { event: unknown }).event);
    assert.deepEqual(
      written.map((row) => [row.kind, row.session_id]),
      [
        ["session.start", "entry-1"],
        ["turn.stop", "entry-1"],
      ],
    );
  });

  void test(`${name}: garbage stdin fails open with a fallback and no row`, (t) => {
    const { env, log } = state(t);
    for (const input of ["{broken", "", "[]", "x".repeat(70_000)]) {
      const result = hook(input, env);
      assert.equal(result.status, 0);
      assert.equal((JSON.parse(result.stdout) as { status: string }).status, "fallback");
    }
    assert.equal(existsSync(log), false);
  });

  void test(`${name}: AO_HOOKS=0 is a silent no-op`, (t) => {
    const { env, log } = state(t);
    const result = hook(stop, { ...env, AO_HOOKS: "0" });
    assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
    assert.equal(existsSync(log), false);
  });

  void test(`${name}: path overrides apply and a write failure stays exit 0`, (t) => {
    const { dir, env } = state(t);
    const fromEnv = join(dir, "env.ndjson");
    const fromFlag = join(dir, "flag.ndjson");
    assert.equal(hook(stop, { ...env, AO_LIFECYCLE_EVENTS_PATH: fromEnv }).status, 0);
    const flagged = hook(stop, { ...env, AO_LIFECYCLE_EVENTS_PATH: fromEnv }, [
      "--events-path",
      fromFlag,
    ]);
    assert.equal(flagged.status, 0);
    assert.deepEqual([rows(fromEnv).length, rows(fromFlag).length], [1, 1]);
    const blocker = join(dir, "file");
    writeFileSync(blocker, "");
    const failed = hook(stop, env, ["--events-path", join(blocker, "events.ndjson")]);
    assert.equal(failed.status, 0);
    assert.equal((JSON.parse(failed.stdout) as { status: string }).status, "emitted");
    assert.ok(failed.stderr.startsWith("lifecycle: events log append failed ("), failed.stderr);
  });

  void test(`${name}: stdin split across writes still appends the row`, async (t) => {
    const { env, log } = state(t);
    const [file, ...prefix] = command();
    const child = spawn(file, [...prefix, "hook", "lifecycle"], { env });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    const closed = once(child, "close");
    child.stdin.write(stop.slice(0, 20));
    await new Promise((resolve) => setTimeout(resolve, 200));
    child.stdin.end(stop.slice(20));
    assert.deepEqual(await closed, [0, null]);
    assert.equal((JSON.parse(stdout) as { status: string }).status, "emitted");
    assert.equal(rows(log).length, 1);
  });

  void test(`${name}: symlinked events paths are never followed`, (t) => {
    const { dir, env } = state(t);
    const victim = join(dir, "victim");
    writeFileSync(victim, "keep\n");
    const created = join(dir, "created");
    symlinkSync(victim, join(dir, "link.ndjson"));
    symlinkSync(created, join(dir, "dangling.ndjson"));
    for (const path of ["link.ndjson", "dangling.ndjson"]) {
      const result = hook(stop, env, ["--events-path", join(dir, path)]);
      assert.equal(result.status, 0);
      assert.ok(result.stderr.startsWith("lifecycle: events log append failed ("), result.stderr);
    }
    assert.equal(readFileSync(victim, "utf8"), "keep\n");
    assert.equal(existsSync(created), false);
  });

  void test(`${name}: --events-path=PATH applies`, (t) => {
    const { dir, env } = state(t);
    const path = join(dir, "equals.ndjson");
    assert.equal(hook(stop, env, [`--events-path=${path}`]).status, 0);
    assert.equal(rows(path).length, 1);
  });

  void test(`${name}: closed stdin exits at once with a fallback`, (t) => {
    const { env, log } = state(t);
    const result = spawnSync(
      "sh",
      ["-c", 'exec 0<&-; exec "$@" hook lifecycle', "sh", ...command()],
      {
        env,
        encoding: "utf8",
        stdio: ["ignore", "pipe", "pipe"],
        timeout: PROCESS_HANG_TIMEOUT_MS,
      },
    );
    assert.equal(result.signal, null, "hook did not exit");
    assert.equal(result.status, 0);
    assert.equal((JSON.parse(result.stdout) as { ok: boolean }).ok, false);
    assert.equal(existsSync(log), false);
  });
}

suite("node", () => [process.execPath, entry]);
// The compiled executable runs the same cases when ORCH_BIN names one.
if (nativeBin !== undefined) suite("compiled", () => [nativeBin]);
