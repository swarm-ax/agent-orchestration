import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import { join } from "node:path";
import test from "node:test";

import { importAntigravity } from "./usage-antigravity.ts";
import { codexTurns } from "./usage-codex.ts";
import { runUsage } from "./usage.ts";

void test("incremental import, partial lines, truncation and rotation", () => {
  const home = fs.mkdtempSync(join(os.tmpdir(), "usage-antigravity-"));
  try {
    const root = join(home, "providers");
    const logs = join(root, "p", "antigravity-acp", "brain", "s", ".system_generated", "logs");
    fs.mkdirSync(logs, { recursive: true });
    const path = join(logs, "transcript.jsonl");
    const ledger = join(home, "ledger.jsonl");
    const state = join(home, "state");
    const ctx = { cwd: home, env: { HOME: home } };
    const run = () => {
      const result = importAntigravity(
        root,
        state,
        ledger,
        ctx,
        "2026-01-01T00:00:00+00:00",
        "1",
        1000,
      );
      assert.equal(result.kind, "handled");
      return result;
    };
    const line = (n: number) =>
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        input_tokens: n,
        cache_read_tokens: 20,
        output_tokens: 3,
        model: "model-1",
        timestamp: "2026-01-01T00:00:00Z",
      }) + "\n";
    fs.writeFileSync(path, line(10) + '{"type":"PLANNER_RESPONSE"');
    fs.writeFileSync(join(logs, "transcript_full.jsonl"), line(999));
    assert.ok(run().stdout.includes("1 recorded"));
    assert.ok(run().stdout.includes("0 recorded"));
    fs.appendFileSync(
      path,
      ',"input_tokens":2,"cache_read_tokens":3,"output_tokens":4}\n' +
        JSON.stringify({ type: "COMPACTION" }) +
        "\n",
    );
    assert.ok(run().stdout.includes("1 recorded, 0 already recorded, 1 markers"));
    let rows = fs
      .readFileSync(ledger, "utf8")
      .trim()
      .split("\n")
      .map(
        (
          text,
        ): { usage: { input_tokens: { value: number }; cached_input_tokens: { value: number } } } =>
          JSON.parse(text) as {
            usage: { input_tokens: { value: number }; cached_input_tokens: { value: number } };
          },
      );
    assert.equal(rows.length, 2);
    assert.ok(rows[0] !== undefined && rows[1] !== undefined);
    assert.equal(rows[0].usage.input_tokens.value, 30);
    assert.equal(rows[0].usage.cached_input_tokens.value, 20);
    assert.equal(rows[1].usage.input_tokens.value, 5);
    const cursor = fs.readdirSync(state).find((name) => name.endsWith(".json"));
    assert.ok(cursor !== undefined);
    assert.equal(fs.statSync(join(state, cursor)).mode & 0o777, 0o600);
    fs.writeFileSync(path, line(5));
    assert.ok(run().stdout.includes("1 recorded"));
    fs.renameSync(path, path + ".old");
    fs.writeFileSync(path, line(6));
    assert.ok(run().stdout.includes("1 recorded"));
    rows = fs
      .readFileSync(ledger, "utf8")
      .trim()
      .split("\n")
      .map(
        (
          text,
        ): { usage: { input_tokens: { value: number }; cached_input_tokens: { value: number } } } =>
          JSON.parse(text) as {
            usage: { input_tokens: { value: number }; cached_input_tokens: { value: number } };
          },
      );
    assert.equal(rows.length, 4);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

void test("Codex orchestrator metadata excludes subagents", () => {
  const turn = [
    { type: "event_msg", payload: { type: "task_started", turn_id: "1" } },
    { type: "event_msg", payload: { type: "task_complete", turn_id: "1" } },
  ];
  const read = (source: unknown) =>
    codexTurns([
      { type: "session_meta", payload: { id: "s", role: "orchestrator", source } },
      ...turn,
    ]);
  assert.equal(read("cli")[0]?.orchestrator, true);
  assert.equal(read({ subagent: {} })[0]?.orchestrator, undefined);
});

void test("usage command imports from the injected home", () => {
  const home = fs.mkdtempSync(join(os.tmpdir(), "usage-command-"));
  try {
    const logs = join(
      home,
      ".t3/userdata/providers/antigravity/p/antigravity-acp/brain/s/.system_generated/logs",
    );
    fs.mkdirSync(logs, { recursive: true });
    fs.writeFileSync(
      join(logs, "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        input_tokens: 1,
        cache_read_tokens: 2,
        output_tokens: 3,
      }) + "\n",
    );
    const assets = join(home, "assets.yaml");
    fs.writeFileSync(assets, "preferences:\n  ledger:\n    usage_enabled: true\n");
    const result = runUsage(
      ["--from", "antigravity", "--assets", assets, "--now", "2026-01-01T00:00:00+00:00"],
      { cwd: home, env: { HOME: home } },
    );
    assert.equal(result.status, "handled", JSON.stringify(result));
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes("1 recorded"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

void test("bad transcripts do not block healthy sessions", () => {
  const home = fs.mkdtempSync(join(os.tmpdir(), "usage-bad-"));
  try {
    const root = join(home, "providers");
    const logs = (id: string) =>
      join(root, "p", "antigravity-acp", "brain", id, ".system_generated", "logs");
    fs.mkdirSync(logs("bad"), { recursive: true });
    fs.mkdirSync(logs("good"), { recursive: true });
    fs.writeFileSync(join(logs("bad"), "transcript.jsonl"), "{\n");
    fs.writeFileSync(
      join(logs("good"), "transcript.jsonl"),
      JSON.stringify({
        type: "PLANNER_RESPONSE",
        input_tokens: 1,
        cache_read_tokens: 2,
        output_tokens: 3,
      }) + "\n",
    );
    const result = importAntigravity(
      root,
      join(home, "state"),
      join(home, "ledger"),
      { cwd: home, env: { HOME: home } },
      "2026-01-01T00:00:00Z",
      "1",
      100,
    );
    assert.equal(result.kind, "handled");
    assert.equal(result.exitCode, 0);
    assert.ok(result.stdout.includes("1 recorded"));
    assert.ok(result.stdout.includes(join(logs("bad"), "transcript.jsonl")));
    assert.ok(result.stdout.includes("action:"));
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

void test("cursor symlinks and non-regular files are rejected", () => {
  const home = fs.mkdtempSync(join(os.tmpdir(), "usage-cursor-"));
  try {
    const root = join(home, "root"),
      state = join(home, "state"),
      ledger = join(home, "ledger");
    const run = () =>
      importAntigravity(
        root,
        state,
        ledger,
        { cwd: home, env: { HOME: home } },
        "2026-01-01T00:00:00Z",
        "1",
        100,
      );
    assert.equal(run().kind, "handled");
    const cursor = fs.readdirSync(state).find((name) => name.endsWith(".json"));
    assert.ok(cursor !== undefined);
    const path = join(state, cursor);
    fs.unlinkSync(path);
    fs.symlinkSync(ledger, path);
    let result = run();
    assert.equal(result.kind, "handled");
    assert.equal(result.exitCode, 1);
    fs.unlinkSync(path);
    fs.mkdirSync(path);
    result = run();
    assert.equal(result.kind, "handled");
    assert.equal(result.exitCode, 1);
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});

void test("ledger deferral propagates", () => {
  const home = fs.mkdtempSync(join(os.tmpdir(), "usage-defer-"));
  try {
    const ledger = join(home, "ledger");
    fs.mkdirSync(ledger);
    assert.throws(() =>
      importAntigravity(
        join(home, "root"),
        join(home, "state"),
        ledger,
        { cwd: home, env: { HOME: home } },
        "2026-01-01T00:00:00Z",
        "1",
        100,
      ),
    );
  } finally {
    fs.rmSync(home, { recursive: true, force: true });
  }
});
