import assert from "node:assert/strict";
import process from "node:process";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../core/yaml.ts";
import { supervisionSettings } from "./settings.ts";
import { runSnapshotCommand, threadSnapshot, validateSnapshot } from "./snapshot-command.ts";

const NOW = Date.parse("2026-12-29T01:00:00Z");
const ENV = { PATH: process.env.PATH, HOME: "/nonexistent", SECRET_TOKEN: "s3cr3t" };

const doc = (over: Record<string, unknown> = {}): Record<string, unknown> => ({
  schema: 1,
  takenAt: "2026-12-29T00:59:00Z",
  source: { kind: "fake", version: "1", complete: true },
  threads: [
    {
      id: "thread-a",
      project: "p",
      title: "t",
      status: "waiting",
      updatedAt: "2026-12-29T00:58:00Z",
      parentId: null,
      relation: "root",
      blockedOnWait: null,
      waitingForInput: false,
      pendingTasks: [{ id: "task-1", kind: "command", awaited: null, ageMs: 5 }],
      children: [{ id: "c", origin: "app_owned", status: "completed", deliveryState: null }],
    },
  ],
  ...over,
});

const validate = (value: unknown) => validateSnapshot(JSON.stringify(value), NOW, 300);

const code = (value: ReturnType<typeof validateSnapshot>): string =>
  value.ok ? "ok" : value.failure.code;

void test("snapshot: a complete fresh document passes; unknown fields read as not blocked", () => {
  const got = validate(doc());
  assert.ok(got.ok);
  const [row] = got.snapshot.threads;
  assert.ok(row !== undefined);
  assert.equal(row.blockedOnWait, false);
  assert.equal(row.pendingTasks[0]?.awaited, false);
});

void test("snapshot: each defect is a typed failure with a stable code", () => {
  const source = { kind: "fake", version: "1", complete: true };
  const cases: [unknown, string][] = [
    [doc({ schema: 2 }), "snapshot-schema-mismatch"],
    [doc({ source: { ...source, complete: false } }), "snapshot-incomplete"],
    [doc({ source: { kind: "fake", version: "1" } }), "snapshot-incomplete"],
    [doc({ source: { kind: "", version: "1", complete: true } }), "snapshot-invalid-shape"],
    [doc({ takenAt: undefined }), "snapshot-stale"],
    [doc({ takenAt: "2026-12-29T00:54:59Z" }), "snapshot-stale"],
    [doc({ takenAt: "2026-12-29T01:10:00Z" }), "snapshot-stale"],
    [doc({ takenAt: "2026-12-29T00:59:00" }), "snapshot-stale"],
    [doc({ threads: {} }), "snapshot-invalid-shape"],
    [doc({ threads: [{ id: "a" }] }), "snapshot-invalid-shape"],
    [
      doc({ threads: [{ id: "a", status: "idle", blockedOnWait: "no" }] }),
      "snapshot-invalid-shape",
    ],
    [doc({ threads: [{ id: "a", status: "idle", pendingTasks: [{}] }] }), "snapshot-invalid-shape"],
    [[], "snapshot-invalid-shape"],
  ];
  for (const [value, expected] of cases)
    assert.equal(code(validate(value)), expected, JSON.stringify(value));
  assert.equal(code(validateSnapshot("{oops", NOW, 300)), "snapshot-invalid-json");
  assert.equal(code(validateSnapshot("", NOW, 300)), "snapshot-invalid-json");
});

const node = (script: string): string[] => [process.execPath, "-e", script];
const run = (command: readonly string[] | undefined, timeoutSeconds = 10) =>
  runSnapshotCommand({ command, invalid: undefined }, ENV, () => NOW, timeoutSeconds);

void test("snapshot command: stdout is validated; the env is minimal", () => {
  const print = `process.stdout.write(${JSON.stringify(JSON.stringify(doc()))})`;
  assert.equal(code(run(node(print))), "ok");
  const leak = `if (process.env.SECRET_TOKEN) process.exit(9); ${print}`;
  assert.equal(code(run(node(leak))), "ok");
});

void test("snapshot command: failures carry a code and never echo adapter output", () => {
  const failed = run(node('process.stderr.write("password=hunter2"); process.exit(3)'));
  assert.ok(!failed.ok);
  assert.deepEqual(failed.failure, { code: "snapshot-exit", reason: "exit status 3" });
  assert.equal(code(run(["/nonexistent/adapter"])), "snapshot-exit");
  assert.equal(code(run(node("setTimeout(() => {}, 30000)"), 1)), "snapshot-timeout");
  const huge = 'process.stdout.write("x".repeat(9 * 1024 * 1024))';
  assert.equal(code(run(node(huge))), "snapshot-output-too-large");
  assert.equal(code(run(undefined)), "snapshot-command-missing");
});

void test("single thread: --thread <id> is appended; any failure reads as unknown", () => {
  const body = JSON.stringify(JSON.stringify(doc()));
  const only = `if (process.argv.slice(1).join(" ") !== "--thread thread-a") process.exit(4); process.stdout.write(${body})`;
  const ask = (command: readonly string[] | undefined, id: string) =>
    threadSnapshot({ command, invalid: undefined }, ENV, id, () => NOW);
  const found = ask([...node(only), "--"], "thread-a");
  assert.ok(found !== "unknown");
  assert.equal(found.id, "thread-a");
  assert.equal(ask([...node(only), "--"], "thread-b"), "unknown");
  assert.equal(ask(undefined, "thread-a"), "unknown");
  assert.equal(ask(["/nonexistent/adapter"], "thread-a"), "unknown");
  assert.equal(ask(node("process.stdout.write('{}')"), "thread-a"), "unknown");
  assert.equal(ask(["true"], "a\0b"), "unknown");
});

const assets = (text: string): YamlMap => parseYaml(text) as YamlMap;

void test("supervision settings: argv lists only, read in one place", () => {
  const notes: string[] = [];
  const none = supervisionSettings(assets("preferences: {}\n"), notes);
  assert.equal(none.snapshot.command, undefined);
  assert.equal(none.delivery.command, undefined);
  assert.equal(none.externalWaitMinutes, 15);
  const good = supervisionSettings(
    assets(
      'preferences:\n  supervision:\n    snapshot_command: [snap, "--json"]\n    delivery_command: [send]\n    external_wait_minutes: 0\n',
    ),
    notes,
  );
  assert.deepEqual(good.snapshot.command, ["snap", "--json"]);
  assert.deepEqual(good.delivery.command, ["send"]);
  assert.equal(good.externalWaitMinutes, 0);
  const bad = supervisionSettings(
    assets(
      'preferences:\n  supervision:\n    snapshot_command: "snap; rm x"\n    delivery_command: []\n',
    ),
    notes,
  );
  assert.equal(bad.snapshot.invalid?.code, "snapshot-command-invalid");
  assert.equal(bad.delivery.invalid?.code, "delivery-command-invalid");
  assert.deepEqual(notes, []);
  assert.equal(code(runSnapshotCommand(bad.snapshot, ENV, () => NOW)), "snapshot-command-invalid");
});
