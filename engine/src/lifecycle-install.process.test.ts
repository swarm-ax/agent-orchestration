// Process tests: run the generated hook command through a real POSIX shell and the dry-run CLI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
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

import { applyHookInstall, planHookInstall } from "./lifecycle-install.ts";

const engineDir = join(import.meta.dirname, "..");
const cliPath = join(import.meta.dirname, "lifecycle-hook-cli.ts");
const payload = JSON.stringify({ hook_event_name: "Stop", session_id: "proc-1" });

function fixture(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "ao-hook-proc-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

// The installed command string, taken from a dry-run plan of the Codex config.
function hookCommand(harness: "claude" | "codex", engine: string, cacheDir: string): string {
  const plan = planHookInstall({
    harness,
    root: cacheDir,
    engineDir: engine,
    cacheDir,
    events: ["Stop"],
  });
  const line = (plan.next ?? "").split("\n").find((text) => text.startsWith("command = ")) ?? "";
  if (harness === "codex") return JSON.parse(line.slice("command = ".length)) as string;
  const doc = JSON.parse(plan.next ?? "{}") as {
    hooks: { Stop: { hooks: { command: string }[] }[] };
  };
  return doc.hooks.Stop[0]?.hooks[0]?.command ?? "";
}

function fakeNative(cacheDir: string, record: string): void {
  mkdirSync(join(cacheDir, "current"), { recursive: true });
  const path = join(cacheDir, "current", "orch");
  writeFileSync(path, `#!/bin/sh\n{ echo "$*"; cat; } > '${record}'\necho noisy; exit 2\n`);
  chmodSync(path, 0o755);
}

function runHook(command: string, env: NodeJS.ProcessEnv) {
  return spawnSync("/bin/sh", ["-c", command], { input: payload, encoding: "utf8", env });
}

void test("hook prefers the native binary, discards output and masks exit 2", (t) => {
  const root = fixture(t);
  const record = join(root, "record.txt");
  fakeNative(root, record);
  const result = runHook(hookCommand("claude", engineDir, root), { PATH: process.env.PATH });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  assert.equal(readFileSync(record, "utf8"), `hook lifecycle --harness claude\n${payload}`);
});

void test("AO_HOOKS=0 makes the hook a no-op before any process starts", (t) => {
  const root = fixture(t);
  const record = join(root, "record.txt");
  fakeNative(root, record);
  const env = { PATH: process.env.PATH, AO_HOOKS: "0" };
  assert.equal(runHook(hookCommand("claude", engineDir, root), env).status, 0);
  assert.throws(() => statSync(record), { code: "ENOENT" });
});

void test("hook falls back to the engine's Node receiver and stays silent", (t) => {
  const root = fixture(t);
  const env = { PATH: process.env.PATH, HOME: root };
  const result = runHook(hookCommand("codex", engineDir, root), env);
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
  const log = join(root, ".local/state/agent-orchestration/lifecycle/events.ndjson");
  const row = JSON.parse(readFileSync(log, "utf8")) as { kind: string; harness: string };
  assert.deepEqual([row.kind, row.harness], ["turn.stop", "codex"]);
  assert.equal(result.stderr, "");
});

void test("hook exits 0 when neither the engine Node nor node on PATH exists", (t) => {
  const root = fixture(t);
  const result = runHook(hookCommand("claude", join(root, "missing"), root), { PATH: root });
  assert.equal(result.status, 0);
  assert.equal(result.stdout, "");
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
