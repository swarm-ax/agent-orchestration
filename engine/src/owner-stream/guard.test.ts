import assert from "node:assert/strict";
import { execFile, execFileSync, spawnSync } from "node:child_process";
import {
  chmodSync,
  closeSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  rmSync,
  statSync,
  unlinkSync,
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
  render,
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

function cli(root: string, scope: string, command: string, ...args: string[]) {
  return spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, "entry.ts"),
      command,
      "--scope",
      scope,
      "--state-root",
      root,
      ...args,
    ],
    { encoding: "utf8", env: { ...process.env, HOME: root, AO_SUBAGENT: "0" } },
  );
}

function sealedRender() {
  const { root } = fixture();
  const key = "rendered";
  const path = join(root, "owner-stream", `${key}.handoff.md`);
  const input = join(root, "input");
  writeFileSync(input, "Original synthetic handoff");
  assert.equal(cli(root, key, "render", "--epoch", "S1", "--handoff-file", input).status, 0);
  return { root, key, path, original: readFileSync(path, "utf8") };
}

void test("render in a fresh epoch cannot replace a sealed handoff or clear its hold", () => {
  const { root, key, path, original } = sealedRender();
  const statePath = guardPath(root, key);
  const state = readFileSync(statePath, "utf8");
  const replacement = cli(root, key, "render", "--epoch", "S2");
  assert.deepEqual(
    {
      handoff: readFileSync(path, "utf8"),
      statePreserved: readFileSync(statePath, "utf8") === state,
      declined: replacement.status !== 0,
      guard: cli(root, key, "check-guard", "--epoch", "S2", "--action", "decide").status,
    },
    { handoff: original, statePreserved: true, declined: true, guard: 2 },
  );
});

void test("preview overflow leaves the sealed handoff untouched", () => {
  const { root, key, path, original } = sealedRender();
  const result = render({
    entries: [],
    standingFiles: [],
    handoff: "Synthetic preview ".repeat(2000),
    nowMs: 2,
    stateRoot: root,
    key,
  });
  assert.equal(readFileSync(path, "utf8"), original);
  assert.notEqual(result.handoffPath, path);
  assert.match(readFileSync(result.handoffPath ?? "", "utf8"), pythonRegex("Synthetic preview"));
});

void test("an 18000-character latest message spills losslessly and seals", () => {
  const { root } = fixture();
  const session = join(root, "session");
  const message = "x".repeat(18000);
  writeFileSync(
    session,
    JSON.stringify({ timestamp: 1, message: { role: "user", content: message } }) + "\n",
  );
  const result = cli(root, "large", "render", "--epoch", "S1", "--session", session);
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, pythonRegex("TRUNCATED_INLINE"));
  assert.ok(Buffer.byteLength(result.stdout) <= 16000);
  assert.equal(cli(root, "large", "check-guard", "--epoch", "S2", "--action", "decide").status, 2);
  const path = join(root, "owner-stream", "large.handoff.md");
  assert.equal(statSync(path).mode & 0o777, 0o600);
  const loaded = cli(root, "large", "load", "--epoch", "S2");
  assert.equal(loaded.status, 0, loaded.stderr);
  assert.equal(loaded.stdout, readFileSync(path, "utf8"));
  assert.ok(loaded.stdout.split("\n").includes(message));
});

void test("authority commands match normalized prefixes on word boundaries", () => {
  const { root } = fixture();
  for (const command of [
    "git push origin main",
    "gh pr merge 12",
    "  worktrees\t --retire lane  ",
    "land-check 12",
    "prod-check project",
    "launch lane",
    "resume thread",
    "decide item",
    "pull_request_merge 12",
    "t3_thread_send thread",
  ]) {
    assert.equal(
      cli(root, "coord", "check-guard", "--epoch", "S2", "--action", command).status,
      2,
      command,
    );
  }
  for (const command of ["git pushy", "gh pr mergeable", "decider"]) {
    assert.equal(evaluateGuard(root, "coord", "S2", command).decision, "warn");
  }
});

void test("hold directs the reader to the public load command and CLI accepts conversation", () => {
  const { root } = fixture();
  const decision = cli(root, "coord", "check-guard", "--epoch", "S2", "--action", "decide");
  assert.equal(decision.status, 2);
  assert.match(
    decision.stderr,
    pythonRegex("action:.*orch owner-stream load --conversation 'coord' --epoch 'S2'"),
  );
  const result = spawnSync(
    process.execPath,
    [
      join(import.meta.dirname, "entry.ts"),
      "load",
      "--conversation",
      "coord",
      "--epoch",
      "S2",
      "--state-root",
      root,
    ],
    { encoding: "utf8", env: { ...process.env, HOME: root } },
  );
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, "Synthetic full package\n");
});

void test("all guard writers respect an exclusive lock for their scope", () => {
  const { root } = fixture();
  const lock = join(root, "owner-stream", "coord.lock");
  const fd = openSync(lock, "wx", 0o600);
  try {
    const statePath = guardPath(root, "coord");
    const original = readFileSync(statePath, "utf8");
    const competing = [
      cli(root, "coord", "render", "--epoch", "S1").status,
      cli(root, "coord", "load", "--epoch", "S2").status,
      cli(root, "coord", "abort", "--epoch", "S1").status,
      cli(root, "coord", "check-guard", "--epoch", "S1", "--action", "item", "--mutation").status,
    ];
    assert.ok(
      competing.every((status) => status !== 0),
      String(competing),
    );
    assert.equal(readFileSync(statePath, "utf8"), original);
    assert.equal(cli(root, "other", "render", "--epoch", "S1").status, 0);
  } finally {
    closeSync(fd);
    unlinkSync(lock);
  }
  assert.equal(cli(root, "coord", "load", "--epoch", "S2").status, 0);
});

void test("corrupt projection and state diagnostics omit input content", () => {
  const { root } = fixture();
  const corrupt = "[CANARY_SECRET]";
  const session = join(root, "session");
  writeFileSync(session, corrupt + "\n");
  const projected = cli(root, "other", "render", "--session", session);
  assert.equal(projected.status, 0);
  assert.match(projected.stderr, pythonRegex("INVALID_JSON"));
  assert.match(projected.stdout, pythonRegex("completeness: incomplete"));
  assert.ok(!projected.stderr.includes("CANARY_SECRET"));

  writeFileSync(guardPath(root, "coord"), corrupt);
  const result = cli(root, "coord", "check-guard", "--epoch", "S2", "--action", "decide");
  assert.notEqual(result.status, 0);
  assert.ok(!result.stderr.includes("CANARY_SECRET"), "Corrupt state leaked JSON content");
  assert.match(result.stderr, pythonRegex("INVALID_JSON"));
});

void test("parallel renders preserve the winning epoch and its matching handoff", async () => {
  const { root } = fixture();
  const run = (epoch: string) =>
    new Promise<boolean>((resolve) => {
      const input = join(root, epoch);
      writeFileSync(input, `Synthetic handoff for ${epoch}`);
      execFile(
        process.execPath,
        [
          join(import.meta.dirname, "entry.ts"),
          "render",
          "--conversation",
          "parallel",
          "--state-root",
          root,
          "--epoch",
          epoch,
          "--handoff-file",
          input,
        ],
        { env: { ...process.env, HOME: root } },
        (error) => resolve(error === null),
      );
    });
  const [first, second] = await Promise.all([run("S1"), run("S2")]);
  assert.notEqual(first, second);
  const winner = first ? "S1" : "S2";
  const loser = first ? "S2" : "S1";
  assert.equal(evaluateGuard(root, "parallel", loser, "decide").decision, "hold");
  assert.match(
    loadGuard(root, "parallel", "S3", 3),
    pythonRegex(`Synthetic handoff for ${winner}`),
  );
});
