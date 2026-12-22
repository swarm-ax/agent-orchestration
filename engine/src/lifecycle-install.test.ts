import assert from "node:assert/strict";
import {
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { defaultCacheDir } from "./lifecycle-install-command.ts";
import { unifiedDiff } from "./lifecycle-install-diff.ts";
import { applyHookInstall, planHookInstall } from "./lifecycle-install.ts";
import type { HookInstallOptions } from "./lifecycle-install.ts";

function fixture(t: { after: (fn: () => void) => void }): string {
  const root = mkdtempSync(join(tmpdir(), "ao-hook-install-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function options(root: string, harness: "claude" | "codex"): HookInstallOptions {
  return {
    harness,
    root,
    engineDir: "/opt/ao/engine",
    cacheDir: "/opt/ao/cache",
    env: { HOME: root },
  };
}

function write(root: string, relative: string, text: string): string {
  const path = join(root, relative);
  mkdirSync(join(path, ".."), { recursive: true });
  writeFileSync(path, text);
  return path;
}

type Settings = { hooks: Record<string, { hooks: { command: string }[] }[] | undefined> };

function stopCommand(text: string | null): string {
  const doc = JSON.parse(text ?? "{}") as Settings;
  return doc.hooks.Stop?.[0]?.hooks[0]?.command ?? "";
}

void test("hook command runs the direct path, honours AO_HOOKS=0 and never exits non-zero", (t) => {
  const root = fixture(t);
  const plan = planHookInstall({ ...options(root, "claude"), engineDir: "/opt/it's/engine" });
  const command = stopCommand(plan.next);
  assert.ok(command.startsWith(": ao-lifecycle-hook; "));
  assert.ok(command.includes('[ "${AO_HOOKS:-1}" != 0 ] || exit 0'));
  assert.ok(!command.includes("current/orch"), "the legacy route never calls the cached orch");
  assert.ok(command.includes("n='/opt/it'\\''s/engine/node_modules/.bin/node'"));
  assert.ok(command.includes("--harness claude"));
  assert.ok(!command.includes("pnpm"));
  assert.ok(command.endsWith("exit 0"));
});

void test("claude dry run prints a new-file diff and writes nothing", (t) => {
  const root = fixture(t);
  const plan = planHookInstall(options(root, "claude"));
  assert.equal(plan.status, "changed");
  assert.ok(plan.diff.startsWith("--- /dev/null\n+++ b/.claude/settings.json\n@@ -0,0 +1,"));
  assert.throws(() => statSync(join(root, ".claude")), { code: "ENOENT" });
  const doc = JSON.parse(plan.next ?? "") as { hooks: Record<string, unknown[]> };
  assert.deepEqual(Object.keys(doc.hooks), [
    "SessionStart",
    "SessionEnd",
    "Stop",
    "SubagentStop",
    "PreCompact",
    "PostCompact",
    "PostToolUseFailure",
  ]);
});

void test("claude apply keeps unrelated keys and is idempotent", (t) => {
  const root = fixture(t);
  const guard = { matcher: "Bash", hooks: [{ type: "command", command: "guard.sh" }] };
  const path = write(
    root,
    ".claude/settings.json",
    JSON.stringify({ model: "x", hooks: { PreToolUse: [guard], Stop: [guard] } }, null, 4),
  );
  const applied = applyHookInstall(options(root, "claude"));
  assert.equal(applied.status, "changed");
  const doc = JSON.parse(readFileSync(path, "utf8")) as Settings & { model: string };
  assert.equal(doc.model, "x");
  assert.deepEqual(doc.hooks.PreToolUse, [guard]);
  const stop = doc.hooks.Stop ?? [];
  assert.equal(stop.length, 2);
  assert.equal(stop[0]?.hooks[0]?.command, "guard.sh");
  const again = applyHookInstall(options(root, "claude"));
  assert.equal(again.status, "unchanged");
  assert.equal(again.diff, "");
});

void test("claude stale managed entry is updated in place, not duplicated", (t) => {
  const root = fixture(t);
  applyHookInstall(options(root, "claude"));
  const moved = { ...options(root, "claude"), engineDir: "/srv/ao/engine", events: ["Stop"] };
  const plan = applyHookInstall(moved);
  assert.equal(plan.status, "changed");
  const text = readFileSync(join(root, ".claude/settings.json"), "utf8");
  const doc = JSON.parse(text) as Settings;
  assert.equal(doc.hooks.Stop?.length, 1);
  assert.ok(stopCommand(text).includes("/srv/ao/engine"));
});

void test("claude invalid settings are a conflict and nothing is written", (t) => {
  const root = fixture(t);
  const path = write(root, ".claude/settings.json", "{ // comment\n}");
  const plan = applyHookInstall(options(root, "claude"));
  assert.equal(plan.status, "conflict");
  assert.equal(plan.reason, "settings file is not valid JSON");
  assert.equal(readFileSync(path, "utf8"), "{ // comment\n}");
  write(root, ".claude/settings.json", '{"hooks": []}');
  assert.equal(planHookInstall(options(root, "claude")).reason, "`hooks` is not an object");
});

void test("codex apply appends blocks, preserves comments and is idempotent", (t) => {
  const root = fixture(t);
  const original =
    '# keep me\nmodel = "m"\n\n[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n\n[[hooks.PreToolUse.hooks]]\ntype = "command"\ncommand = \'guard.sh\'';
  const path = write(root, ".codex/config.toml", original);
  const plan = applyHookInstall(options(root, "codex"));
  assert.equal(plan.status, "changed");
  const text = readFileSync(path, "utf8");
  assert.ok(text.startsWith(original + "\n\n# agent-orchestration lifecycle hook"));
  assert.ok(plan.diff.includes("-command = 'guard.sh'\n\\ No newline at end of file\n"));
  for (const event of ["SessionStart", "SessionEnd", "Stop", "SubagentStop", "PreCompact"]) {
    assert.ok(text.includes(`[[hooks.${event}]]\n\n[[hooks.${event}.hooks]]\n`));
  }
  assert.ok(text.includes('command = ": ao-lifecycle-hook; [ \\"${AO_HOOKS:-1}\\" != 0 ]'));
  assert.equal(applyHookInstall(options(root, "codex")).status, "unchanged");
  const moved = applyHookInstall({ ...options(root, "codex"), engineDir: "/srv/engine" });
  assert.equal(moved.status, "changed");
  const updated = readFileSync(path, "utf8");
  assert.equal(updated.split("[[hooks.Stop]]").length, 2);
  assert.ok(updated.includes("/srv/engine/src/lifecycle-hook-cli.ts"));
});

void test("codex inline hooks definitions are a conflict", (t) => {
  const root = fixture(t);
  write(root, ".codex/config.toml", "[hooks]\nStop = []\n");
  assert.equal(planHookInstall(options(root, "codex")).status, "conflict");
  write(root, ".codex/config.toml", "hooks = { }\n");
  assert.equal(planHookInstall(options(root, "codex")).status, "conflict");
  write(root, ".codex/config.toml", "[hooks.Stop] # trailing comment\n");
  assert.equal(planHookInstall(options(root, "codex")).status, "conflict");
});

void test("AO_HOOKS=0 makes apply a no-op while dry run still shows the diff", (t) => {
  const root = fixture(t);
  const disabled = { ...options(root, "codex"), env: { HOME: root, AO_HOOKS: "0" } };
  assert.equal(planHookInstall(disabled).status, "changed");
  const applied = applyHookInstall(disabled);
  assert.equal(applied.status, "disabled");
  assert.throws(() => statSync(join(root, ".codex")), { code: "ENOENT" });
});

void test("an empty HOME never yields a cache relative to the working directory", () => {
  assert.throws(() => defaultCacheDir({ HOME: "" }), {
    message: "HOME is empty; set HOME or AO_BIN_CACHE_DIR",
  });
  assert.equal(
    defaultCacheDir({ HOME: "", XDG_CACHE_HOME: "/xdg" }),
    join("/xdg", "agent-orchestration", "bin"),
  );
  assert.equal(defaultCacheDir({ HOME: "", AO_BIN_CACHE_DIR: "/pinned" }), "/pinned");
});

void test("native cache dir defaults to AO_BIN_CACHE_DIR, then XDG_CACHE_HOME", (t) => {
  const root = fixture(t);
  const base = { harness: "codex" as const, root, engineDir: "/e", route: "native" as const };
  const env = { HOME: root, XDG_CACHE_HOME: "/xdg", AO_BIN_CACHE_DIR: "/pinned" };
  assert.ok((planHookInstall({ ...base, env }).reason ?? "").includes("/pinned/current/orch"));
  const xdg = { HOME: root, XDG_CACHE_HOME: "/xdg" };
  const reason = planHookInstall({ ...base, env: xdg }).reason ?? "";
  assert.ok(reason.includes("/xdg/agent-orchestration/bin/current"));
});

void test("guard entries carry each harness's matcher and stay opt-in", (t) => {
  const root = fixture(t);
  const events = ["PreToolUse"];
  const claude = JSON.parse(planHookInstall({ ...options(root, "claude"), events }).next ?? "") as {
    hooks: { PreToolUse: { matcher: string; hooks: { command: string }[] }[] };
  };
  const group = claude.hooks.PreToolUse[0];
  assert.ok(group !== undefined);
  assert.equal(group.matcher, "Bash|Monitor");
  assert.ok((group.hooks[0]?.command ?? "").includes("AO_CMD_GUARD"));
  const codex = planHookInstall({ ...options(root, "codex"), events }).next ?? "";
  assert.ok(
    codex.includes('[[hooks.PreToolUse]]\nmatcher = "^Bash$"\n\n[[hooks.PreToolUse.hooks]]'),
  );
  const defaults = planHookInstall(options(root, "claude")).next ?? "";
  assert.ok(!defaults.includes("PreToolUse"));
});

void test("unified diff marks missing final newlines and keeps 3 context lines", () => {
  assert.equal(unifiedDiff("f", "a\n", "a\n"), "");
  const diff = unifiedDiff("f", "1\n2\n3\n4\n5\nend", "1\n2\n3\n4\n5\nend\nnew\n");
  assert.equal(
    diff,
    "--- a/f\n+++ b/f\n@@ -3,4 +3,5 @@\n 3\n 4\n 5\n-end\n\\ No newline at end of file\n+end\n+new\n",
  );
});

void test("F2: codex subtables and dotted keys under a managed event are a conflict", (t) => {
  const root = fixture(t);
  for (const text of [
    '[hooks.Stop.hooks]\ntype = "command"\n',
    "hooks.Stop.hooks = []\n",
    "[hooks]\nStop.hooks = []\n",
  ]) {
    const path = write(root, ".codex/config.toml", text);
    assert.equal(applyHookInstall(options(root, "codex")).status, "conflict", text);
    assert.equal(readFileSync(path, "utf8"), text);
  }
});

void test("F3: a dangling config symlink is a conflict and stays a symlink", (t) => {
  const root = fixture(t);
  mkdirSync(join(root, ".claude"));
  const link = join(root, ".claude/settings.json");
  symlinkSync(join(root, "missing/settings.json"), link);
  const plan = applyHookInstall(options(root, "claude"));
  assert.equal(plan.status, "conflict");
  assert.equal(plan.reason, "config path is a broken symlink");
  assert.ok(lstatSync(link).isSymbolicLink());
  const target = write(root, "dotfiles/settings.json", "{}\n");
  rmSync(link);
  symlinkSync(target, link);
  assert.equal(applyHookInstall(options(root, "claude")).status, "changed");
  assert.ok(lstatSync(link).isSymbolicLink());
  assert.ok(stopCommand(readFileSync(target, "utf8")).includes(": ao-lifecycle-hook"));
});

void test("F4: codex re-apply updates the managed timeout", (t) => {
  const root = fixture(t);
  const path = join(root, ".codex/config.toml");
  applyHookInstall(options(root, "codex"));
  const plan = applyHookInstall({ ...options(root, "codex"), timeoutSec: 30 });
  assert.equal(plan.status, "changed");
  const text = readFileSync(path, "utf8");
  assert.equal(text.split("timeout = 30").length - 1, 6);
  assert.ok(!text.includes("timeout = 10"));
  assert.equal(applyHookInstall({ ...options(root, "codex"), timeoutSec: 30 }).status, "unchanged");
});
