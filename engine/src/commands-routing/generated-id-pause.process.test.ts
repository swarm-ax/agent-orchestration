import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { runDefer } from "./defer.ts";
import { requireNoPause } from "./pause-scan.ts";
import { runSelect } from "./select.ts";

const orch = join(import.meta.dirname, "../../../skills/agent-orchestration/scripts/orch.py");
const assets =
  "version: 1\nproviders:\n  - id: claude\n    status: ok\n  - id: codex\n    status: ok\n";
const GENERATED = "i-79403a38";
const offer = [
  "--complexity",
  "standard",
  "--risk",
  "low",
  "--available",
  "claude:claude-opus-5-5",
];

function plan(key: string | undefined, ids = false): string {
  const head = ids
    ? "| ID | Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- | --- |\n| A | Prune"
    : "| Item | State | PR / issue | Needs owner |\n| --- | --- | --- | --- |\n| Prune";
  const mark =
    key === undefined ? "" : `\n<!-- orch:paused ${JSON.stringify({ [key]: "wait" })} -->`;
  return `## Current state\n${head} | pending | #12 | |\n- Repo: maintainers/orchard\n${mark}\n`;
}

const cases: [name: string, text: string, ref: string, holds: boolean][] = [
  ["a pull request pause, generated ID", plan("ref #12"), GENERATED, true],
  ["a qualified pull request pause", plan("ref maintainers/orchard#12"), GENERATED, true],
  ["a whole plan pause", plan("plan"), GENERATED, true],
  ["an upper-case generated ID", plan("ref #12"), "I-79403A38", false],
  ["a generated item pause", plan(`item ${GENERATED}`), GENERATED, true],
  ["an explicit item pause", plan("item A", true), "A", true],
  ["a pull request pause on an explicit ID", plan("ref #12", true), "A", true],
  ["a pull request pause by number", plan("ref #12"), "#12", true],
  ["no pause", plan(undefined), GENERATED, false],
];

function sandbox(text: string) {
  const root = mkdtempSync(join(tmpdir(), "generated-pause-"));
  const [home, work] = [join(root, "home"), join(root, "work")];
  mkdirSync(join(home, "plans"), { recursive: true });
  mkdirSync(work);
  writeFileSync(join(home, "assets.yaml"), assets);
  writeFileSync(join(home, "ledger.jsonl"), "");
  writeFileSync(join(home, "plans/p.md"), text);
  const env = {
    PATH: process.env.PATH,
    HOME: home,
    XDG_STATE_HOME: join(home, "state"),
    AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
    LANG: "C.UTF-8",
    PYTHONDONTWRITEBYTECODE: "1",
    AO_HOST_ID: "h",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) => spawnSync("git", args, { cwd: work, env });
  git("init", "-q");
  git("remote", "add", "origin", "https://github.com/maintainers/orchard.git");
  writeFileSync(join(work, "AGENTS.md"), "## Orchestration\n\n- Repo-name: orchard\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "one");
  const call = { cwd: work, assetsPath: join(home, "assets.yaml"), repoRoot: work, env };
  const ledger = () => readFileSync(join(home, "ledger.jsonl"), "utf8");
  return { root, home, work, env, call, ledger };
}

for (const command of ["select", "defer"] as const)
  for (const [name, text, ref, holds] of cases)
    void test(`${command}: ${name}`, () => {
      const role = command === "select" ? ["--role", "implementer"] : [];
      const argv = [...role, "--ref", ref, ...offer];
      const [oracle, box] = [sandbox(text), sandbox(text)];
      try {
        const python = spawnSync("python3", [orch, command, ...argv], {
          cwd: oracle.work,
          env: { ...oracle.env, _AO_HANDED_OFF: "1" },
          encoding: "utf8",
        });
        const held = python.stdout.includes("until the owner resumes it");
        assert.equal(held, holds || held, python.stdout);
        const run = command === "select" ? runSelect : runDefer;
        const result = run(argv, box.call);
        if (held || result.kind === "defer") {
          assert.equal(result.kind, "defer", JSON.stringify(result));
          assert.equal(box.ledger(), "");
        } else {
          assert.equal(result.exitCode, python.status);
          assert.equal(result.stdout, python.stdout);
        }
      } finally {
        for (const each of [oracle, box]) rmSync(each.root, { recursive: true, force: true });
      }
    });

const cli = join(import.meta.dirname, "../cli.ts");

for (const [name, text, ref] of cases)
  void test(`hybrid engine, select: ${name}`, () => {
    const argv = ["select", "--role", "implementer", "--ref", ref, ...offer];
    const [oracle, box] = [sandbox(text), sandbox(text)];
    try {
      const python = spawnSync("python3", [orch, ...argv], {
        cwd: oracle.work,
        env: { ...oracle.env, _AO_HANDED_OFF: "1" },
        encoding: "utf8",
      });
      const hybrid = spawnSync(process.execPath, [cli, ...argv], {
        cwd: box.work,
        env: { ...box.env, AO_ENGINE: "hybrid" },
        encoding: "utf8",
      });
      assert.equal(hybrid.status, python.status, hybrid.stderr);
      assert.equal(hybrid.stdout, python.stdout);
    } finally {
      for (const each of [oracle, box]) rmSync(each.root, { recursive: true, force: true });
    }
  });

for (const [name, text, ref, holds] of cases)
  void test(`pause scan: ${name}`, () => {
    const box = sandbox(text);
    try {
      if (holds) assert.throws(() => requireNoPause(box.home, ref));
    } finally {
      rmSync(box.root, { recursive: true, force: true });
    }
  });
