// `node src/supervision/entry.ts tick|timer`: the command a per-user timer runs, and its installer.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const entry = fileURLToPath(new URL("./entry.ts", import.meta.url));

const PLAN = [
  "# sample",
  "",
  "## Current state",
  "",
  "- Owner thread: owner-a",
  "",
  "| ID | Item | State | Needs owner | Threads |",
  "| --- | --- | --- | --- | --- |",
  "| child | child | in progress | no | worker-1 |",
  "",
].join("\n");

function run(root: string, args: string[], env: Record<string, string> = {}) {
  return spawnSync(process.execPath, [entry, ...args], {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", HOME: root, ...env },
    cwd: root,
  });
}

void test("tick prints one informational envelope per crossing, then stays silent", () => {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-cli-"));
  try {
    const plans = join(root, ".config", "agent-orchestration", "plans");
    mkdirSync(plans, { recursive: true });
    writeFileSync(
      join(root, ".config", "agent-orchestration", "assets.yaml"),
      "preferences:\n  tick:\n    sources: local\n",
    );
    writeFileSync(join(plans, "sample.md"), PLAN);
    const row = {
      id: "worker-1",
      status: "idle",
      last_run_outcome: "completed",
      last_activity_at: "2026-11-20T20:55:00Z",
    };
    writeFileSync(join(plans, ".conversations.snapshot.json"), JSON.stringify({ threads: [row] }));
    const first = run(root, ["tick", "--now", "2026-11-20T21:00:00Z"]);
    assert.equal(first.status, 0, first.stderr);
    const lines = first.stdout.trimEnd().split("\n");
    assert.equal(lines.length, 1, first.stdout);
    const envelope = JSON.parse(lines[0] ?? "") as Record<string, unknown>;
    assert.deepEqual(
      [envelope.recipient, envelope.requiresResponse, envelope.requestsWork],
      ["owner-a", false, false],
    );
    const quiet = run(root, ["tick", "--now", "2026-11-20T21:05:00Z"]);
    assert.deepEqual([quiet.status, quiet.stdout, quiet.stderr], [0, "", ""]);
    const off = run(root, ["tick"], { AO_SUPERVISION: "0" });
    assert.deepEqual([off.status, off.stdout, off.stderr], [0, "", ""]);
    const usage = run(root, ["tick", "--bogus"]);
    assert.equal(usage.status, 2);
    assert.ok(usage.stderr.startsWith("usage: tick "), usage.stderr);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("timer install is a dry run without --apply and rejects every unknown flag", () => {
  const root = mkdtempSync(join(tmpdir(), "orch-supervision-timer-cli-"));
  try {
    const config = join(root, "config");
    const env = { XDG_CONFIG_HOME: config, XDG_CACHE_HOME: join(root, "cache") };
    const flags = ["--scheduler", "systemd", "--allow-transient-path"];
    const dry = run(root, ["timer", "install", ...flags], env);
    assert.equal(dry.status, 0, dry.stderr);
    assert.ok(dry.stdout.includes("+OnUnitInactiveSec=5min"), dry.stdout);
    assert.ok(dry.stdout.includes(`${entry}" "tick"`), dry.stdout);
    const tail = dry.stderr.trimEnd().split("\n");
    assert.equal(
      tail[0]?.startsWith("note: tick.sources is llm, so each tick only says so;"),
      true,
    );
    assert.equal(tail[1], "changed: systemd timer");
    assert.equal(tail.at(-1), "action: rerun timer install with --apply to write and activate");
    assert.equal(existsSync(join(config, "systemd")), false);
    for (const bad of [
      ["--scheduler", "upstart"],
      ["--bogus"],
      ["--no-apply", "--apply"],
      ["--scheduler"],
      ["--apply", "--scheduler", "cron", "extra"],
    ]) {
      const usage = run(root, ["timer", "install", ...bad]);
      assert.equal(usage.status, 2, bad.join(" "));
      assert.ok(usage.stderr.startsWith("usage: timer install|uninstall"), usage.stderr);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
