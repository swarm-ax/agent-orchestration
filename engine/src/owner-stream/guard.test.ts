import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdtempSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, test } from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import {
  abortGuard,
  evaluateGuard,
  guardPath,
  loadGuard,
  sealGuard,
  writePrivate,
} from "./entry.ts";

const roots: string[] = [];
afterEach(() => {
  for (const dir of roots.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "owner-guard-"));
  roots.push(root);
  const path = join(root, "handoff.md");
  writePrivate(path, "Synthetic full package\n");
  sealGuard(root, "coord", "S1", path, 1);
  return { root, path };
}
void test("lanes and subagents are isolated and unsafe keys are rejected", () => {
  const { root } = fixture();
  assert.equal(evaluateGuard(root, "lane-1", "S2", "decide").decision, "allow");
  assert.equal(
    evaluateGuard(root, "coord", "S2", "decide", { isSubagent: true }).decision,
    "allow",
  );
  assert.equal(evaluateGuard(root, "coord", "S2", "decide").decision, "hold");
  assert.throws(() => guardPath(root, "t3:coord"), pythonRegex("action:"));
});
void test("interrupted epoch advises and aborts upon mutation", () => {
  const { root } = fixture();
  assert.throws(() => loadGuard(root, "coord", "S1", 2), pythonRegex("action:.*freshContext"));
  assert.equal(evaluateGuard(root, "coord", "S2", "decide").decision, "hold");
  const result = evaluateGuard(root, "coord", "S1", "decide");
  assert.equal(result.decision, "advisory");
  assert.match(result.message ?? "", pythonRegex("advisory:(?:.|\\n)*action:"));
  assert.equal(
    evaluateGuard(root, "coord", "S1", "item", { isMutation: true, nowMs: 2 }).exitCode,
    0,
  );
  assert.equal(evaluateGuard(root, "coord", "S2", "decide").decision, "allow");
  assert.throws(() => loadGuard(root, "coord", "S2", 3), pythonRegex("action:"));
});
void test("fresh epoch holds authority actions, warns on reversible actions, and load clears guard", () => {
  const { root } = fixture();
  for (const action of [
    "land-check",
    "prod-check",
    "launch",
    "worktrees --retire",
    "resume",
    "decide",
    "git push",
    "gh pr merge",
    "pull_request_merge",
    "t3_thread_send",
  ]) {
    const result = evaluateGuard(root, "coord", "S2", action);
    assert.equal(result.exitCode, 2);
    assert.equal(result.decision, "hold");
    assert.match(result.message ?? "", pythonRegex("action:.*load"));
  }
  for (const action of ["select", "item", "board"]) {
    const result = evaluateGuard(root, "coord", "S2", action);
    assert.equal(result.decision, "warn");
    assert.equal(result.exitCode, 0);
    assert.match(result.message ?? "", pythonRegex("warning:(?:.|\\n)*action:"));
  }
  assert.equal(loadGuard(root, "coord", "S2", 3), "Synthetic full package\n");
  assert.equal(evaluateGuard(root, "coord", "S2", "decide").decision, "allow");
});
void test("load rejects unsafe modes and Git paths without clearing guard", () => {
  const { root, path } = fixture();
  chmodSync(path, 0o644);
  assert.throws(() => loadGuard(root, "coord", "S2", 2), pythonRegex("action:"));
  assert.equal(evaluateGuard(root, "coord", "S2", "decide").decision, "hold");
  const repo = join(root, "repo");
  mkdirSync(repo);
  mkdirSync(join(repo, ".git"));
  const gitFile = join(repo, "file");
  writeFileSync(gitFile, "synthetic", { mode: 0o600 });
  sealGuard(root, "coord", "S1", gitFile, 3);
  assert.throws(() => loadGuard(root, "coord", "S2", 4), pythonRegex("action:"));
  abortGuard(root, "coord", "S1", 5);
  assert.equal(evaluateGuard(root, "coord", "S2", "decide").decision, "allow");
});
void test("CLI renders bounded inline content and loads full private handoff", () => {
  const { root } = fixture();
  const session = join(root, "session");
  const handoff = join(root, "input");
  writeFileSync(
    session,
    [
      JSON.stringify({
        timestamp: 1,
        message: { role: "user", content: "older " + "x".repeat(3000) },
      }),
      JSON.stringify({ timestamp: 2, message: { role: "user", content: "synthetic recent" } }),
      "",
    ].join("\n"),
  );
  writeFileSync(handoff, "Synthetic open question?\n");
  const entry = join(import.meta.dirname, "entry.ts");
  const env = { ...process.env, HOME: root, AO_SUBAGENT: "0" };
  const args = ["--scope", "cli", "--state-root", root];
  const output = execFileSync(
    process.execPath,
    [
      entry,
      "render",
      ...args,
      "--epoch",
      "S1",
      "--session",
      session,
      "--handoff-file",
      handoff,
      "--inline-token-limit",
      "150",
      "--now",
      "100",
    ],
    { encoding: "utf8", env },
  );
  assert.match(output, pythonRegex("TRUNCATED_INLINE"));
  assert.match(output, pythonRegex("advisory:(?:.|\\n)*action:"));
  assert.match(output, pythonRegex("synthetic recent"));
  assert.match(output, pythonRegex("Synthetic open question\\?"));
  const path = join(root, "owner-stream", "cli.handoff.md");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.match(readFileSync(path, "utf8"), pythonRegex("older x{100}"));
  const hold = spawnSync(
    process.execPath,
    [entry, "check-guard", ...args, "--epoch", "S2", "--action", "decide"],
    { encoding: "utf8", env },
  );
  assert.equal(hold.status, 2);
  assert.match(hold.stderr, pythonRegex("action:"));
  const full = execFileSync(process.execPath, [entry, "load", ...args, "--epoch", "S2"], {
    encoding: "utf8",
    env,
  });
  assert.equal(full, readFileSync(path, "utf8"));
  assert.equal(
    spawnSync(
      process.execPath,
      [entry, "check-guard", ...args, "--epoch", "S2", "--action", "decide"],
      { encoding: "utf8", env },
    ).status,
    0,
  );
});
