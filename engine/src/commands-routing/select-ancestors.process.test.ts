import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { pythonRegex } from "../parity/regex.ts";
import { resetWrite, writeGuard } from "../slice-router/wrote.ts";
import { runSelect } from "./entry.ts";

const ORCH = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const ASSETS =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const ARGS = [
  "--role",
  "reviewer",
  "--ref",
  "github.com/acme/orchard#7",
  "--available",
  "claude:claude-opus-5-5,codex:gpt-6-2-sol",
  "--implementer",
  "claude-opus-5-5",
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--run-id",
  "auto",
  "--rubric",
  "size=1,uncertainty=1,deps=0,consequences=1,verification=1,coordination=0",
];
const FOREIGN = { event: "review-round", repo: "grove", ref: "#7", round: 1, result: "clean" };
const SHADOW = "cross-repo shadow depends on git state read before the lock";
const ANCESTRY = "shallow or grafted Git ancestry";
const mask = (text: string) =>
  text
    .replace(pythonRegex('"ts":"[^"]*"', "g"), '"ts":""')
    .replace(pythonRegex("[0-9a-f]{32}", "g"), "ID");

type Case = {
  name: string;
  shape?: "shallow" | "grafts" | "linked" | "linked-grafts" | "tip" | "partial" | "subdirectory";
  dangling?: "shallow" | "info/grafts";
  row?: Record<string, unknown>;
  defer?: string;
  beforeWrite?: "shallow" | "info/grafts";
  oracleHold?: true;
};

function fixture(root: string, spec: Case) {
  const home = join(root, "home");
  const original = join(root, "original");
  const work = join(root, "work");
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    TZ: process.env.TZ,
    LANG: "C.UTF-8",
    GIT_CONFIG_NOSYSTEM: "1",
    AO_HOST_ID: "test",
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
  };
  const git = (cwd: string, ...args: string[]) =>
    execFileSync(
      "git",
      [
        "-c",
        "user.name=Tester",
        "-c",
        "user.email=test@example.invalid",
        "-c",
        "maintenance.auto=false",
        "-c",
        "gc.auto=0",
        ...args,
      ],
      {
        cwd,
        env,
        encoding: "utf8",
      },
    ).trim();
  const policy = (name: string) => `## Orchestration\n\n- Repo-name: ${name}\n`;
  mkdirSync(home, { recursive: true });
  writeFileSync(env.AGENT_ORCHESTRATION_ASSETS, ASSETS);
  const ledger = join(home, "ledger.jsonl");
  const initial = spec.row === undefined ? "" : JSON.stringify(spec.row) + "\n";
  writeFileSync(ledger, initial);

  git(root, "init", "-q", "-b", "main", original);
  const cap = spec.oracleHold ? '- Review-options: {"max_rounds": 1}\n' : "";
  writeFileSync(join(original, "AGENTS.md"), policy("orchard") + cap);
  if (spec.shape === "subdirectory") {
    mkdirSync(join(original, "sub"));
    writeFileSync(join(original, "sub/AGENTS.md"), policy("grove") + cap);
  }
  git(original, "add", ".");
  git(original, "commit", "-qm", "base");
  git(original, "commit", "-qm", "head", "--allow-empty");
  const head = git(original, "rev-parse", "HEAD");
  const side = join(root, "side");
  git(original, "worktree", "add", "-qb", "side", side, "HEAD^");
  writeFileSync(join(side, "AGENTS.md"), policy("grove"));
  git(side, "commit", "-qam", "foreign name");
  const common = spec.shape === "shallow" ? work : original;
  if (spec.shape === "shallow") git(root, "clone", "-q", "--depth=1", `file://${original}`, work);
  else git(original, "worktree", "add", "-q", "--detach", work, head);
  git(
    work,
    "remote",
    ...(spec.shape === "shallow" ? ["set-url", "origin"] : ["add", "origin"]),
    "https://github.com/acme/orchard.git",
  );
  if (spec.shape === "tip") {
    git(work, "update-ref", "refs/remotes/origin/main", git(side, "rev-parse", "HEAD"));
    git(work, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  }
  if (spec.shape === "partial") git(work, "config", "remote.origin.promisor", "true");
  const grafts = () => writeFileSync(join(common, ".git/info/grafts"), head + "\n");
  if (spec.shape === "grafts" || spec.shape === "linked-grafts") grafts();
  if (spec.dangling !== undefined)
    symlinkSync(join(root, "absent"), join(common, ".git", spec.dangling));
  const repoRoot = spec.shape === "grafts" ? original : work;
  const cwd = spec.shape === "subdirectory" ? join(repoRoot, "sub") : repoRoot;
  const beforeLock = () => {
    if (spec.beforeWrite !== undefined)
      writeFileSync(join(common, ".git", spec.beforeWrite), head + "\n");
  };
  return { cwd, repoRoot, env, ledger, initial, beforeLock };
}

function compare(spec: Case): void {
  const root = mkdtempSync(join(tmpdir(), "select-ancestors-"));
  try {
    const oracle = fixture(join(root, "python"), spec);
    const native = fixture(join(root, "native"), spec);
    const expected = spawnSync("python3", ["-IB", ORCH, "select", ...ARGS], {
      cwd: oracle.cwd,
      env: oracle.env,
      encoding: "utf8",
      timeout: 60_000,
    });
    assert.ifError(expected.error);
    assert.equal(expected.status, spec.oracleHold ? 3 : 0, expected.stderr + expected.stdout);
    if (spec.oracleHold) assert.equal(readFileSync(oracle.ledger, "utf8"), oracle.initial);
    resetWrite();
    const result = runSelect(ARGS, {
      cwd: native.cwd,
      repoRoot: native.repoRoot,
      assetsPath: native.env.AGENT_ORCHESTRATION_ASSETS,
      env: native.env,
      selectHooks: { beforeLock: native.beforeLock },
    });
    const after = readFileSync(native.ledger, "utf8");
    if (spec.defer !== undefined) {
      assert.deepEqual(result, { kind: "defer", reason: spec.defer });
      assert.equal(after, native.initial);
      assert.equal(writeGuard(ARGS), undefined);
      return;
    }
    assert.equal(result.kind, "handled", JSON.stringify(result));
    assert.deepEqual(
      [result.exitCode, mask(result.stdout), result.stderr, mask(after)],
      [
        expected.status,
        mask(expected.stdout),
        expected.stderr,
        mask(readFileSync(oracle.ledger, "utf8")),
      ],
    );
    assert.match(
      result.stdout,
      pythonRegex(spec.row === undefined ? "action:" : "advisory:.*shadow=unresolved"),
    );
    assert.notEqual(after, native.initial);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

const cases: Case[] = [
  { name: "a subdirectory without a history-dependent row", shape: "subdirectory" },
  {
    name: "a subdirectory policy makes a same-number round local to Python",
    shape: "subdirectory",
    row: FOREIGN,
    oracleHold: true,
    defer: "repository name history from a subdirectory needs Python",
  },
  ...(["shallow", "info/grafts"] as const).map((dangling) => ({
    name: `a dangling ${dangling} symlink in a linked worktree's common directory`,
    dangling,
    row: FOREIGN,
    defer: ANCESTRY,
  })),
  { name: "a shallow clone without an ancestor walk", shape: "shallow" },
  {
    name: "a shallow clone requiring an ancestor walk",
    shape: "shallow",
    row: FOREIGN,
    defer: ANCESTRY,
  },
  { name: "grafts without an ancestor walk", shape: "grafts" },
  { name: "grafts before an ancestor walk", shape: "grafts", row: FOREIGN, defer: ANCESTRY },
  {
    name: "common-directory grafts in a linked worktree",
    shape: "linked-grafts",
    row: FOREIGN,
    defer: ANCESTRY,
  },
  { name: "a partial clone without an ancestor walk", shape: "partial" },
  {
    name: "a promisor remote before an ancestor walk",
    shape: "partial",
    row: FOREIGN,
    defer: "partial or unreadable Git configuration",
  },
  { name: "a declaration confined to another worktree branch", shape: "linked", row: FOREIGN },
  {
    name: "a foreign same-number receipt whose row has no commit fields",
    row: { ...FOREIGN, repo: "forest" },
  },
  {
    name: "that declaration on the selected remote tip",
    shape: "tip",
    row: FOREIGN,
    defer: "other rows name the pull request",
  },
  {
    name: "object presence outside the captured refs",
    row: { ...FOREIGN, head: "f".repeat(40) },
    defer: SHADOW,
  },
  {
    name: "grafts created between ranking and the receipt lock",
    row: FOREIGN,
    beforeWrite: "info/grafts",
    defer: ANCESTRY,
  },
  {
    name: "common shallow file created between ranking and the receipt lock",
    row: FOREIGN,
    beforeWrite: "shallow",
    defer: ANCESTRY,
  },
];
for (const spec of cases) await test(spec.name, () => compare(spec));
