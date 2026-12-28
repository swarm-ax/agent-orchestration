import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";

import { runDigest } from "./digest.ts";

const root = join(new URL("./", import.meta.url).pathname, "../../..");
const orchPy = join(root, "skills/agent-orchestration/scripts/orch.py");

const RECEIPT = {
  STATUS: "DONE",
  PR: "https://github.com/owner/repo/pull/42",
  HEAD: "a".repeat(40),
  CHECKS: "café passed",
  OBSTACLES: ["note 😀"],
  VERIFICATION: [{ command: "pnpm test", exit_code: 0 }],
  SUMMARY: "first line\nsecond line",
};

const fenced = (value: unknown): string => "```orch-receipt\n" + JSON.stringify(value) + "\n```";

const codexRow = (text: string): string =>
  JSON.stringify({
    type: "response_item",
    payload: {
      type: "message",
      role: "assistant",
      phase: "final_answer",
      content: [{ type: "output_text", text }],
    },
  });

const codexEvent = (type: string, turnId = "t1"): string =>
  JSON.stringify({ type: "event_msg", payload: { type, turn_id: turnId } });

function oracle(argv: string[], cwd: string, home: string) {
  return spawnSync("python3", [orchPy, ...argv], {
    cwd,
    encoding: "utf8",
    timeout: 30_000,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: home,
      XDG_STATE_HOME: join(home, ".local/state"),
      XDG_CONFIG_HOME: join(home, ".config"),
      LANG: "C.UTF-8",
      PYTHONDONTWRITEBYTECODE: "1",
      _AO_HANDED_OFF: "1",
    },
  });
}

function makeT3Db(path: string, runId: string, text: string): void {
  const db = new DatabaseSync(path);
  db.exec(`
    CREATE TABLE orchestration_v2_projection_runs(run_id, thread_id, status, completed_at);
    CREATE TABLE orchestration_v2_projection_messages(run_id, thread_id, role, streaming, node_id, created_at, message_id, payload_json);
    CREATE TABLE orchestration_v2_projection_nodes(node_id, parent_node_id, run_id, thread_id, kind);
    CREATE TABLE orchestration_v2_projection_run_attempts(run_id, attempt_ordinal, root_node_id);
    INSERT INTO orchestration_v2_projection_runs VALUES ('${runId}', 'thread', 'completed', '2026-12-01T00:00:00Z');
    INSERT INTO orchestration_v2_projection_run_attempts VALUES ('${runId}', 1, 'root');
    INSERT INTO orchestration_v2_projection_nodes VALUES ('root', NULL, '${runId}', 'thread', 'root_turn');
    INSERT INTO orchestration_v2_projection_nodes VALUES ('msg', 'root', '${runId}', 'thread', 'assistant_message');
  `);
  db.prepare(
    "INSERT INTO orchestration_v2_projection_messages VALUES (?, 'thread', 'assistant', 0, 'msg', '2026-12-01T00:00:00Z', '1', ?)",
  ).run(runId, JSON.stringify({ text }));
  db.close();
}

await test("digest matches Python byte-for-byte across codex and t3 sources", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "digest-parity-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = join(dir, "home");
  const env = {
    cwd: dir,
    assetsPath: join(home, ".config/agent-orchestration/assets.yaml"),
    env: { HOME: home },
  };

  const okRollout = join(dir, "ok.jsonl");
  writeFileSync(
    okRollout,
    [codexEvent("task_started"), codexRow(fenced(RECEIPT)), codexEvent("task_complete")].join(
      "\n",
    ) + "\n",
  );
  const statusRollout = join(dir, "status.jsonl");
  writeFileSync(
    statusRollout,
    [
      codexEvent("task_started"),
      codexRow(`STATUS: DONE\nPR https://github.com/o/r/pull/7, head ${"b".repeat(40)}\n`),
      codexEvent("task_complete"),
    ].join("\n") + "\n",
  );
  const abortedRollout = join(dir, "aborted.jsonl");
  writeFileSync(
    abortedRollout,
    [codexEvent("task_started"), codexRow(fenced(RECEIPT)), codexEvent("turn_aborted")].join("\n") +
      "\n",
  );
  const badJsonRollout = join(dir, "bad.jsonl");
  writeFileSync(badJsonRollout, "not json\n");

  const t3Db = join(dir, "t3.sqlite");
  makeT3Db(t3Db, "run-1", fenced(RECEIPT));
  const beforeDb = readFileSync(t3Db);
  const garbageDb = join(dir, "garbage.sqlite");
  writeFileSync(garbageDb, "not a sqlite database\n");

  const cases: string[][] = [
    ["digest", "--from", "codex", "--input", "ok.jsonl"],
    ["digest", "--from", "codex", "--input", "status.jsonl"],
    ["digest", "--from", "codex", "--input", "aborted.jsonl"],
    ["digest", "--from", "codex", "--input", "bad.jsonl"],
    ["digest", "--from", "t3", "--run-id", "run-1", "--state-db", "t3.sqlite"],
    ["digest", "--from", "t3", "--run-id", "missing", "--state-db", "t3.sqlite"],
    ["digest", "--from", "t3", "--run-id", "run-1", "--state-db", "garbage.sqlite"],
    ["digest", "--from", "t3", "--run-id", "run-fixture-1"],
  ];

  for (const argv of cases) {
    const ts = runDigest(argv.slice(1), env);
    assert.equal(ts.status, "handled", argv.join(" "));
    const py = oracle(argv, dir, home);
    assert.equal(ts.exitCode, py.status, `${argv.join(" ")} exit code`);
    assert.equal(ts.stdout, py.stdout, `${argv.join(" ")} stdout`);
    assert.equal(ts.stderr, py.stderr, `${argv.join(" ")} stderr`);
  }
  assert.deepEqual(readFileSync(t3Db), beforeDb);

  const badUtf8 = join(dir, "bad-utf8.jsonl");
  writeFileSync(badUtf8, Buffer.from([0xff, 0xfe, 0x0a]));
  const deferred = runDigest(["--from", "codex", "--input", "bad-utf8.jsonl"], env);
  assert.equal(deferred.status, "defer");
});
