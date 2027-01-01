import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { PROCESS_HANG_TIMEOUT_MS } from "../../tooling/process-timeout.fixture.ts";
import { runRetroCommand } from "./entry.ts";

const now = "2026-12-26T12:00:00Z";
const oracle = new URL("../../../skills/agent-orchestration/scripts/orch.py", import.meta.url)
  .pathname;
const assets = `
providers:
  - id: example
    family: codex
    groups:
      - id: example-model
        efforts: [low, medium]
harnesses:
  codex:
    routines:
      tick:
        interval_minutes: 10
    preferences:
      runtime:
        engine: hybrid
preferences:
  runtime:
    engine: hybrid
  backlog:
    auto_signal_threshold: 3
`;
function fixture(t: TestContext, source: string) {
  const cwd = fs.mkdtempSync(join(tmpdir(), "backlog-admission-"));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  const assetsPath = join(cwd, "assets.yaml");
  const ledger = join(cwd, "events.jsonl");
  fs.writeFileSync(assetsPath, source);
  fs.writeFileSync(
    ledger,
    JSON.stringify({ event: "friction", repo: "demo", issue: "#8", ts: now }) + "\n",
  );
  fs.writeFileSync(
    join(cwd, ".forge-states.json"),
    JSON.stringify({
      "example/demo": { "8": { state: "open", ts: now, priority_fields: { Recurs: "by-design" } } },
    }),
  );
  const env = { HOME: cwd, PATH: process.env.PATH ?? "", CODEX_THREAD_ID: "fixture" };
  return {
    cwd,
    ledger,
    assetsPath,
    env,
    argv: ["--repo", "demo", "--assets", assetsPath, "--ledger", ledger, "--now", now],
  };
}

void test("realistic assets using providers and harnesses match Python", (t) => {
  const box = fixture(t, assets);
  const result = runRetroCommand("backlog", box.argv, box);
  const expected = spawnSync("python3", [oracle, "backlog", ...box.argv], {
    cwd: box.cwd,
    env: { ...box.env, AO_LEDGER_CACHE: "0", _AO_HANDED_OFF: "1" },
    encoding: "utf8",
    timeout: PROCESS_HANG_TIMEOUT_MS,
  });
  assert.equal(expected.status, 0, expected.stderr);
  assert.ok(expected.stdout.includes("4 occurrence(s)"), expected.stdout);
  assert.deepEqual(result, {
    status: "handled",
    exitCode: expected.status,
    stdout: expected.stdout,
    stderr: expected.stderr,
  });
});

void test("preflight defers invalid flags, assets and Priority before reading the ledger", (t) => {
  const box = fixture(t, assets);
  const read = t.mock.method(fs, "openSync");
  syncBuiltinESMExports();
  try {
    assert.equal(runRetroCommand("backlog", box.argv, box).status, "handled");
    assert.ok(read.mock.calls.some(({ arguments: args }) => args[0] === box.ledger));
    read.mock.resetCalls();
    const badClock = box.argv.slice(0, -1).concat("invalid");
    assert.equal(runRetroCommand("backlog", badClock, box).status, "defer");
    assert.ok(!read.mock.calls.some(({ arguments: args }) => args[0] === box.ledger));
    fs.mkdirSync(join(box.cwd, "plans"));
    fs.writeFileSync(
      join(box.cwd, "plans", "p.md"),
      "## Current state\n| Item | Needs owner |\n| Legacy | no |\n",
    );
    assert.equal(runRetroCommand("backlog", [...box.argv, "--plan", "p"], box).status, "handled");
    fs.unlinkSync(join(box.cwd, "plans", "p.md"));
    read.mock.resetCalls();
    fs.writeFileSync(box.assetsPath, "preferences: {backlog: {unknown_key: 1}}\n");
    assert.equal(runRetroCommand("backlog", box.argv, box).status, "defer");
    fs.writeFileSync(box.assetsPath, assets);
    fs.writeFileSync(
      join(box.cwd, "AGENTS.md"),
      '## Orchestration\n- Priority: {"unknown_key":1}\n',
    );
    assert.equal(runRetroCommand("backlog", box.argv, box).status, "defer");
    assert.ok(!read.mock.calls.some(({ arguments: args }) => args[0] === box.ledger));
  } finally {
    read.mock.restore();
    syncBuiltinESMExports();
  }
});

void test("a harness override of backlog preferences defers before evidence", (t) => {
  const box = fixture(t, "harnesses: {codex: {preferences: {priority: {enabled: false}}}}\n");
  const result = runRetroCommand("backlog", box.argv, box);
  assert.equal(result.status, "defer");
});

void test("provider IDs that collide in Python defer", (t) => {
  const box = fixture(t, "providers: [{id: example}, {id: EXAMPLE}]\n");
  assert.equal(runRetroCommand("backlog", box.argv, box).status, "defer");
});

void test("a backlog that defers after reading the ledger saves no summary", (t) => {
  const box = fixture(t, assets);
  // Outside the ledger's folder, where a summary may be written.
  const caches = fs.mkdtempSync(join(tmpdir(), "backlog-caches-"));
  t.after(() => fs.rmSync(caches, { recursive: true, force: true }));
  const later = Date.now() + 10_000;
  t.mock.method(Date, "now", () => later);
  const answer = (ts: string) => {
    const dated = { event: "friction", repo: "demo", issue: "#8", ts };
    fs.writeFileSync(box.ledger + ".archive-0000000000000001", JSON.stringify(dated) + "\n");
    const cache = join(caches, ts.replaceAll(":", ""));
    const env = { ...box.env, XDG_CACHE_HOME: cache };
    const { status } = runRetroCommand("backlog", box.argv, { ...box, env });
    return [status, fs.existsSync(cache)];
  };
  assert.deepEqual(answer("20260304T010000Z"), ["defer", false]);
  assert.deepEqual(answer("2026-03-04T01:00:00Z"), ["handled", true]);
});

const sizeless = { skip: process.platform !== "linux" };
void test("assets that hold more than their size says defer", sizeless, (t) => {
  const box = fixture(t, assets);
  const argv = ["--repo", "demo", "--assets", "/proc/version", "--now", now];
  const result = runRetroCommand("backlog", argv, box);
  assert.equal(result.status, "defer", JSON.stringify(result));
});
