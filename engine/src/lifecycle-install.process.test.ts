// Process tests: run the generated hook command through a real POSIX shell and the dry-run CLI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { lifecycleSignature } from "./lifecycle-events.ts";
import { applyHookInstall, planHookInstall } from "./lifecycle-install.ts";

const engineDir = join(import.meta.dirname, "..");
const cliPath = join(import.meta.dirname, "lifecycle-hook-cli.ts");
const nativeEntry = join(import.meta.dirname, "native.ts");
const FALLBACK_NOTICE = "ao-lifecycle-hook: native orch lacks this hook; using the legacy command";
const NO_RECEIVER_NOTICE = "ao-lifecycle-hook: no Node runtime found; lifecycle event dropped";
const payload = JSON.stringify({ hook_event_name: "Stop", session_id: "proc-1" });

function fixture(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "ao-hook-proc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

type Route = "legacy" | "native";
type Plan = { harness: "claude" | "codex"; engine: string; cacheDir: string; route?: Route };

// The installed command string, taken from a dry-run plan of the Codex config.
function hookCommand(plan: Plan, event = "Stop", env: NodeJS.ProcessEnv = {}): string {
  const { harness, engine, cacheDir, route } = plan;
  const options = { harness, root: cacheDir, engineDir: engine, cacheDir, events: [event], env };
  const result = planHookInstall(route === undefined ? options : { ...options, route });
  assert.equal(result.status, "changed", result.reason ?? "");
  const line = (result.next ?? "").split("\n").find((text) => text.startsWith("command = ")) ?? "";
  if (harness === "codex") return JSON.parse(line.slice("command = ".length)) as string;
  const doc = JSON.parse(result.next ?? "{}") as {
    hooks: Record<string, { hooks: { command: string }[] }[]>;
  };
  return doc.hooks[event]?.[0]?.hooks[0]?.command ?? "";
}

function fakeNative(cacheDir: string, record: string, kind: "record" | "old" | "native"): void {
  mkdirSync(join(cacheDir, "current"), { recursive: true });
  const path = join(cacheDir, "current", "orch");
  const bodies = {
    record: `{ echo "$*"; cat; } > '${record}'\necho noisy; exit 2`,
    old: `echo "$*" >> '${record}'; echo "usage: python3 -S orch.py hook probe" >&2; exit 2`,
    native: `exec '${process.execPath}' '${nativeEntry}' "$@"`,
  };
  writeFileSync(path, `#!/bin/sh\n${bodies[kind]}\n`);
  chmodSync(path, 0o755);
}

function runHook(command: string, env: NodeJS.ProcessEnv, input = payload) {
  return spawnSync("/bin/sh", ["-c", command], { input, encoding: "utf8", env });
}

function logRows(root: string): { kind: string; harness: string; signature: string }[] {
  const log = join(root, ".local/state/agent-orchestration/lifecycle/events.ndjson");
  if (!existsSync(log)) return [];
  return readFileSync(log, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as { kind: string; harness: string; signature: string });
}

void test("legacy route (default) runs the Node receiver even when a cached orch exists", (t) => {
  const root = fixture(t);
  const record = join(root, "record.txt");
  fakeNative(root, record, "record");
  const env = { PATH: process.env.PATH, HOME: root };
  const result = runHook(
    hookCommand({ harness: "claude", engine: engineDir, cacheDir: root }),
    env,
  );
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  assert.throws(() => statSync(record), { code: "ENOENT" });
  assert.deepEqual(
    logRows(root).map((row) => row.harness),
    ["claude"],
  );
});

void test("native route calls the cached orch, discards stdout and masks its exit", (t) => {
  const root = fixture(t);
  fakeNative(root, join(root, "unused"), "native");
  const plan = { harness: "codex" as const, engine: engineDir, cacheDir: root };
  const command = hookCommand(plan, "Stop", { AO_HOOK_ROUTE: "native" });
  assert.ok(command.includes(`hook lifecycle --harness codex`));
  const result = runHook(command, { PATH: process.env.PATH, HOME: root });
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  assert.deepEqual(
    logRows(root).map((row) => [row.kind, row.harness]),
    [["turn.stop", "codex"]],
  );
});

void test("native route falls back to the Node receiver with a one-line notice", (t) => {
  const root = fixture(t);
  const record = join(root, "record.txt");
  fakeNative(root, join(root, "unused"), "native");
  const command = hookCommand({
    harness: "claude",
    engine: engineDir,
    cacheDir: root,
    route: "native",
  });
  fakeNative(root, record, "old");
  const result = runHook(command, { PATH: process.env.PATH, HOME: root });
  assert.deepEqual([result.status, result.stdout], [0, ""]);
  assert.equal(result.stderr, `${FALLBACK_NOTICE}\n`);
  assert.deepEqual(
    logRows(root).map((row) => row.harness),
    ["claude"],
  );
});

void test("install refuses the native route when the cached orch lacks the subcommand", (t) => {
  const root = fixture(t);
  const record = join(root, "record.txt");
  fakeNative(root, record, "old");
  const base = {
    harness: "claude" as const,
    root,
    engineDir,
    cacheDir: root,
    route: "native" as const,
  };
  const plan = planHookInstall(base);
  assert.equal(plan.status, "conflict");
  assert.ok((plan.reason ?? "").includes("lacks `hook lifecycle`"), plan.reason ?? "");
  assert.ok((plan.reason ?? "").endsWith("--route legacy"));
  assert.equal(planHookInstall({ ...base, env: { AO_HOOK_ROUTE: "x" } }).status, "conflict");
  assert.equal(
    planHookInstall({ harness: "claude", root, env: { AO_HOOK_ROUTE: "bogus" } }).reason,
    "AO_HOOK_ROUTE must be legacy or native",
  );
});

void test("AO_HOOKS=0 makes the hook a no-op before any process starts", (t) => {
  const root = fixture(t);
  const record = join(root, "record.txt");
  fakeNative(root, join(root, "unused"), "native");
  const command = hookCommand({
    harness: "claude",
    engine: engineDir,
    cacheDir: root,
    route: "native",
  });
  fakeNative(root, record, "record");
  const env = { PATH: process.env.PATH, AO_HOOKS: "0", HOME: root };
  const result = runHook(command, env);
  assert.deepEqual([result.status, result.stdout, result.stderr], [0, "", ""]);
  assert.throws(() => statSync(record), { code: "ENOENT" });
  const legacy = runHook(hookCommand({ harness: "codex", engine: engineDir, cacheDir: root }), env);
  assert.deepEqual([legacy.status, legacy.stdout, legacy.stderr], [0, "", ""]);
  assert.deepEqual(logRows(root), []);
});

void test("adapters tolerate unknown fields, emit stable signatures and show the fallback", (t) => {
  const root = fixture(t);
  fakeNative(root, join(root, "unused"), "native");
  const env = { PATH: process.env.PATH, HOME: root };
  const extra = JSON.stringify({ hook_event_name: "Stop", session_id: "c-1", future: { x: 1 } });
  for (const harness of ["claude", "codex"] as const) {
    for (const route of ["legacy", "native"] as const) {
      const command = hookCommand({ harness, engine: engineDir, cacheDir: root, route });
      const ok = runHook(command, env, extra);
      assert.deepEqual([ok.status, ok.stdout, ok.stderr], [0, "", ""], `${harness} ${route}`);
      const bad = runHook(command, env, "{not json");
      assert.deepEqual([bad.status, bad.stdout], [0, ""]);
      assert.ok(bad.stderr.startsWith("lifecycle: fallback to snapshot "), bad.stderr);
      assert.ok(bad.stderr.endsWith(" (malformed JSON payload)\n"));
      assert.equal(bad.stderr.split("\n").length, 2);
    }
  }
  const rows = logRows(root);
  assert.equal(rows.length, 4);
  assert.deepEqual(new Set(rows.map((row) => row.signature)).size, 1);
  assert.equal(rows[0]?.signature, lifecycleSignature("turn.stop", null, null, null));
});

void test("hook exits 0 with a notice when neither the engine Node nor node on PATH exists", (t) => {
  const root = fixture(t);
  const plan = { harness: "claude" as const, engine: join(root, "missing"), cacheDir: root };
  const result = runHook(hookCommand(plan), { PATH: root });
  assert.deepEqual([result.status, result.stdout], [0, ""]);
  assert.equal(result.stderr, `${NO_RECEIVER_NOTICE}\n`);
});

void test("guard entry blocks through run.sh, the native orch, and the fallback", (t) => {
  const root = fixture(t);
  const record = join(root, "record.txt");
  fakeNative(root, join(root, "unused"), "native");
  const bash = (command: string) => JSON.stringify({ tool_name: "Bash", tool_input: { command } });
  const env = { PATH: process.env.PATH, HOME: root, AO_CMD_GUARD: "1" };
  const commands = [
    hookCommand({ harness: "claude", engine: engineDir, cacheDir: root }, "PreToolUse"),
    hookCommand(
      { harness: "codex", engine: engineDir, cacheDir: root, route: "native" },
      "PreToolUse",
    ),
  ];
  for (const command of commands) {
    assert.equal(runHook(command, env, bash("pkill -f node")).status, 2, command);
    assert.equal(runHook(command, env, bash("ls")).status, 0);
    assert.equal(runHook(command, { ...env, AO_CMD_GUARD: "0" }, bash("pkill -f node")).status, 0);
  }
  fakeNative(root, record, "old");
  const fallback = runHook(commands[1] ?? "", env, bash("pkill -f node"));
  assert.equal(fallback.status, 2);
  assert.ok(fallback.stderr.startsWith(`${FALLBACK_NOTICE}\n`));
});

void test("install CLI dry run prints the diff and writes nothing", (t) => {
  const root = fixture(t);
  const env = { ...process.env, AO_BIN_CACHE_DIR: join(root, "cache") };
  const run = (args: string[]) =>
    spawnSync(process.execPath, [cliPath, "install", ...args], { encoding: "utf8", env });
  const dry = run(["--harness", "codex", "--root", root]);
  assert.equal(dry.status, 0);
  assert.ok(dry.stdout.startsWith("--- /dev/null\n+++ b/.codex/config.toml\n"));
  assert.ok(dry.stderr.startsWith("changed: "));
  assert.throws(() => statSync(join(root, ".codex")), { code: "ENOENT" });
  assert.equal(run(["--harness", "gemini"]).status, 2);
  assert.equal(run(["--harness", "codex", "--route", "bogus"]).status, 2);
  const guard = run(["--harness", "claude", "--root", root, "--guard"]);
  assert.ok(guard.stdout.includes('"matcher": "Bash|Monitor"'));
  assert.ok(guard.stdout.includes("tooling/guard/run.sh"));
  const native = run(["--harness", "codex", "--root", root, "--route", "native"]);
  assert.equal(native.status, 1);
  assert.ok(native.stderr.startsWith("conflict: "));
  assert.ok(native.stderr.includes("lacks `hook lifecycle`"));
});

// Parse-checks generated TOML with a real parser (stdlib tomllib, isolated mode).
function tomlParses(path: string): boolean {
  const code = "import sys, tomllib; tomllib.load(open(sys.argv[1], 'rb'))";
  return spawnSync("python3", ["-I", "-c", code, path], { encoding: "utf8" }).status === 0;
}

void test("F2: generated codex config parses as TOML on fresh, existing and re-applied files", (t) => {
  const root = fixture(t);
  const path = join(root, ".codex/config.toml");
  const base = { harness: "codex" as const, root, engineDir, cacheDir: root };
  applyHookInstall(base);
  assert.equal(tomlParses(path), true);
  writeFileSync(path, '# c\n[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n[hooks.extra]\nx = 1 # tail');
  applyHookInstall(base);
  assert.equal(tomlParses(path), true);
  applyHookInstall({ ...base, timeoutSec: 30, cacheDir: join(root, "it's") });
  assert.equal(tomlParses(path), true);
  for (const text of ["[hooks.Stop.hooks]\n", "hooks.Stop.hooks = []\n"]) {
    writeFileSync(path, text);
    applyHookInstall(base);
    assert.equal(tomlParses(path), true, text);
  }
});
