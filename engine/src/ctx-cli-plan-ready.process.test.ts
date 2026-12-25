import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

const cli = fileURLToPath(new URL("./cli.ts", import.meta.url));

function temporary(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-ready-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

function run(...args: string[]) {
  return spawnSync(process.execPath, [cli, ...args], { encoding: "utf8" });
}

function output(...args: string[]): string {
  const result = run(...args);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  return result.stdout;
}

const orch = fileURLToPath(
  new URL("../../skills/agent-orchestration/scripts/orch.py", import.meta.url),
);

function pythonReady(plan: string, assets: string): { stdout: string; ready: unknown } {
  const result = spawnSync(
    "python3",
    ["-I", orch, "item", "ready", plan, "--assets", assets, "--json"],
    { encoding: "utf8", env: { ...process.env, _AO_HANDED_OFF: "1" } },
  );
  assert.equal(result.status, 0, result.stderr);
  const data = (JSON.parse(result.stdout) as { data: { ready: Record<string, unknown>[] } }).data;
  return { stdout: result.stdout, ready: data.ready.map(({ id, height }) => ({ id, height })) };
}

function tsReady(plan: string, ...extra: string[]): unknown {
  const parsed = JSON.parse(output("plan", "ready", "--file", plan, "--json", ...extra)) as {
    ready: Record<string, unknown>[];
  };
  return parsed.ready.map(({ id, height }) => ({ id, height }));
}

void test("plan ready matches Python item ready for defaults and configured state prefixes", (t) => {
  const root = temporary(t);
  const write = (name: string, rows: string[][]) => {
    const file = join(root, name);
    const lines = rows.map(([id, state, after]) => `| ${id} | ${id} | ${state} | no | ${after} |`);
    writeFileSync(
      file,
      [
        "# Plan",
        "## Current state",
        "  ## Later",
        "| ID | Item | State | Needs owner | After |",
        "| --- | --- | --- | --- | --- |",
        ...lines,
        "",
      ].join("\n"),
      "utf8",
    );
    return file;
  };
  const none = join(root, "none.yaml");
  writeFileSync(none, "", "utf8");
  const plain = write("plain.md", [
    ["a", "done", ""],
    ["b", "hecho", ""],
    ["c", "finished", ""],
    ["d", "pending", "a"],
    ["e", "pending", "b"],
    ["f", "dropped", ""],
    ["g", "pending", "f, d"],
    ["h", "Done: merged", ""],
    ["i", "pending", "h"],
  ]);
  const base = pythonReady(plain, none);
  assert.deepEqual(tsReady(plain), base.ready);
  assert.deepEqual(base.ready, [
    { id: "d", height: 1 },
    { id: "i", height: 0 },
  ]);

  const custom = join(root, "custom.yaml");
  writeFileSync(
    custom,
    [
      "preferences:",
      "  plans:",
      "    warn_blocked_without_friction: FALSE",
      "  board:",
      "    state_prefixes:",
      "      done:",
      "        - archived",
      '        - "Released  Final"',
      "      blocked: [Straße, ẞtop, ſlow, Οδος]",
      '      pending: ["To  Do", Backlog]',
      "",
    ].join("\n"),
    "utf8",
  );
  const rows = write("custom.md", [
    ["s1", "ARCHIVED", ""],
    ["s2", "released   final", ""],
    ["s3", "STRASSE", ""],
    ["s4", "ΟΔΟΣ", ""],
    ["s5", "ſlow", ""],
    ["s6", "ẞTOP", ""],
    ["s7", "backlog", "s3"],
    ["s8", "TO DO", "s1, s2"],
    ["s9", "dropped", ""],
    ["s10", "pending", "s9, s8"],
    ["s11", "archived", ""],
    ["s12", "Backlog", "s11"],
  ]);
  const expected = pythonReady(rows, custom);
  assert.deepEqual(expected.ready, [
    { id: "s8", height: 1 },
    { id: "s12", height: 0 },
  ]);
  assert.deepEqual(tsReady(rows, "--state-prefixes-json", expected.stdout), expected.ready);
  assert.notDeepEqual(tsReady(rows), expected.ready);
});

void test("plan ready rejects bad prefixes, missing tables, and unsafe plans", (t) => {
  const root = temporary(t);
  const plan = join(root, "plan.md");
  writeFileSync(plan, "# Plan\n## Current state\nNo table\n", "utf8");
  assert.equal(run("plan", "ready", "--file", plan).status, 2);
  writeFileSync(
    plan,
    "## Current state\n| ID | Item | State | Needs owner |\n| --- | --- | --- | --- |\n| a | A | pending | no |\n",
    "utf8",
  );
  assert.equal(output("plan", "ready", "--file", plan), "a (height 0) A\n");
  assert.equal(run("plan", "ready", "--file", plan, "--state-prefixes-json", "{").status, 2);
  assert.equal(run("plan", "ready", "--file", join(root, "plan.txt")).status, 2);
  assert.equal(run("plan", "ready").status, 2);
});
