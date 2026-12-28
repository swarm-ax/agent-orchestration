import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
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
import { test } from "node:test";
import type { TestContext } from "node:test";
import { fileURLToPath } from "node:url";

import { digest } from "../../plan-catalog/projection.ts";
import { handled } from "../shared/result.ts";
import { editPlan, type PlansEnv } from "./plan-file.ts";

// Ports uncovered structured-plan cases from tests/test_plan_structured.py (#618, PR 5b prep).
const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const HEADER = "# Plan\n\n## Current state\n\n";
const TABLE =
  HEADER +
  "| ID | Item | State | PR / issue | Needs owner |\n" +
  "| --- | --- | --- | --- | --- |\n" +
  "| a | Seed | pending |  | no |\n";
const EDIT = "Edited outside orch.\n";

type CommitStatus = { status: string; digest?: string; reason?: string; adopted?: boolean };

function fixture(t: TestContext, text = TABLE) {
  const root = mkdtempSync(join(tmpdir(), "orch-plan-structured-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  const plans = join(root, "plans");
  mkdirSync(plans);
  const plan = join(plans, "sample.md");
  const catalog = join(plans, "sample.catalog.sqlite");
  const lock = `${plan}.items.lock.sqlite`;
  const assets = join(root, "assets.yaml");
  writeFileSync(assets, "preferences:\n  plans:\n    state: markdown\n", "utf8");
  writeFileSync(plan, text, "utf8");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    TMPDIR: tmpdir(),
  };
  const plansEnv: PlansEnv = {
    cwd: root,
    home,
    repoRoot: root,
    assetsPath: assets,
    env,
  };
  const sync = (file = plan, ...flags: string[]) => {
    const result = spawnSync(process.execPath, [cli, "plan", "sync", "--file", file, ...flags], {
      env,
      encoding: "utf8",
    });
    return { status: result.status, stdout: result.stdout, stderr: result.stderr };
  };
  const commit = (
    newText: string,
    base = digest(readFileSync(plan)),
    file = plan,
  ): CommitStatus => {
    const result = spawnSync(process.execPath, [cli], {
      env: { ...env, AO_INTERNAL_STREAM: "plan-catalog" },
      input: JSON.stringify({ op: "commit", file, base, text: newText }),
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as CommitStatus;
  };
  return { root, plans, plan, catalog, lock, env, plansEnv, sync, commit };
}

void test("editPlan keeps an external edit made after its read", (t) => {
  const { plan, plansEnv } = fixture(t);
  const before = readFileSync(plan, "utf8");
  const cases = ["pause", "resume", "reopen"] as const;
  for (const label of cases) {
    const current = readFileSync(plan, "utf8");
    const marker = `<!-- ${label} -->\n`;
    assert.throws(
      () =>
        editPlan(plansEnv, plan, (viewed) => ({
          result: handled(0, [label]),
          lines: [...viewed.lines, marker],
          commit: (write) => {
            appendFileSync(plan, EDIT, "utf8");
            return write();
          },
        })),
      { message: "Markdown changed before projection replace" },
    );
    assert.equal(readFileSync(plan, "utf8"), current + EDIT);
  }
  assert.equal(readFileSync(plan, "utf8"), before + EDIT.repeat(cases.length));
});

void test("plan-catalog commit stream commits an edit and plan sync accepts it", (t) => {
  const { plan, commit, sync } = fixture(t);
  const updated = TABLE.replace("| a | Seed | pending |", "| a | Seed | done |");
  const res = commit(updated);
  assert.equal(res.status, "synced");
  assert.ok(readFileSync(plan, "utf8").includes("| a | Seed | done |"));
  assert.equal(sync().status, 0);
});

void test("rollback refuses unsynced resume, repeats cleanly while valid, and rejects corrupt markers", (t) => {
  const { plan, catalog, commit, sync } = fixture(t);
  assert.equal(sync(plan, "--rollback").status, 2);
  assert.equal(sync(plan, "--resume-structured").status, 2);
  assert.equal(existsSync(catalog), false);

  const running = TABLE.replace("| a | Seed | pending |", "| a | Seed | running |");
  assert.equal(commit(running).status, "synced");
  assert.equal(sync().status, 0);
  assert.equal(sync(plan, "--rollback").status, 0);
  assert.equal(sync().status, 2);

  const before = readFileSync(plan);
  const blocked = commit(
    before.toString("utf8").replace("| a | Seed | running |", "| a | Seed | done |"),
  );
  assert.equal(blocked.status, "deferred");
  assert.ok((blocked.reason ?? "").includes("rollback is active"), blocked.reason);
  assert.deepEqual(readFileSync(plan), before);

  assert.equal(sync(plan, "--rollback").status, 0);
  const corrupt = before
    .toString("utf8")
    .replace("<!-- orch:items:end -->", "<!-- orch:items:oops -->");
  writeFileSync(plan, corrupt, "utf8");
  assert.equal(sync(plan, "--rollback").status, 2);
  assert.equal(sync(plan, "--resume-structured").status, 2);

  writeFileSync(plan, before);
  assert.equal(sync(plan, "--resume-structured").status, 0);
  const done = before.toString("utf8").replace("| a | Seed | running |", "| a | Seed | done |");
  assert.equal(commit(done).status, "synced");
  assert.equal(sync().status, 0);
});

void test("plan-catalog commit stream refuses a commit beaten by an external edit and sync recovers", (t) => {
  const { plan, commit, sync } = fixture(t);
  assert.equal(sync().status, 0);
  const syncedText = readFileSync(plan, "utf8");
  const staleBase = digest(Buffer.from(syncedText, "utf8"));
  const edited = syncedText + EDIT;
  writeFileSync(plan, edited, "utf8");

  const next = syncedText.replace("| a | Seed | pending |", "| a | Seed | done |");
  const res = commit(next, staleBase);
  assert.equal(res.status, "deferred");
  assert.ok((res.reason ?? "").includes("Markdown changed before commit"), res.reason);
  assert.equal(readFileSync(plan, "utf8"), edited);
  assert.equal(sync().status, 0);
});

void test("plain plan sync checks the plan before creating catalog or lock files", (t) => {
  const { plans, sync } = fixture(t);
  const bad = join(plans, "bad.md");
  writeFileSync(
    bad,
    TABLE.replace("## Current state\n\n", "## Current state\n\n<!-- orch:items:start -->\n"),
    "utf8",
  );
  const missing = join(plans, "missing.md");
  for (const target of [bad, missing]) {
    const res = sync(target);
    assert.equal(res.status, 2, res.stderr);
    assert.equal(existsSync(target.slice(0, -3) + ".catalog.sqlite"), false);
    assert.equal(existsSync(`${target}.items.lock.sqlite`), false);
  }
});

void test("hand edits are adopted on commit and markdown-mode editPlan leaves the catalog untouched", (t) => {
  const { plan, catalog, plansEnv, commit, sync } = fixture(t);
  assert.equal(commit(TABLE.replace("| no |", "| no |")).status, "synced");
  const handEdited = readFileSync(plan, "utf8").replace("| Seed |", "| Hand edit |");
  writeFileSync(plan, handEdited, "utf8");
  const adopted = commit(
    handEdited.replace("| Hand edit | pending |  | no |", "| Hand edit | pending |  | no |"),
  );
  assert.equal(adopted.status, "synced");
  assert.equal(adopted.adopted, true);
  assert.ok(readFileSync(plan, "utf8").includes("| a | Hand edit | pending |"));
  assert.equal(sync().status, 0);

  const beforeMtime = statSync(catalog, { bigint: true }).mtimeNs;
  const beforeBytes = readFileSync(catalog);
  const result = editPlan(plansEnv, plan, (viewed) => ({
    result: handled(0, ["ok"]),
    lines: [...viewed.lines, "Markdown-only note.\n"],
  }));
  assert.equal(result.status, "handled");
  assert.ok(readFileSync(plan, "utf8").includes("Markdown-only note."));
  assert.equal(statSync(catalog, { bigint: true }).mtimeNs, beforeMtime);
  assert.deepEqual(readFileSync(catalog), beforeBytes);
});

void test("plan-catalog commit stream keeps the catalog in step across add, pause, close and reopen", (t) => {
  const { plan, commit, sync } = fixture(t);
  assert.equal(sync().status, 0);
  const add = readFileSync(plan, "utf8").replace(
    "<!-- orch:items:end -->",
    "| b | Second | pending |  | no |\n<!-- orch:items:end -->",
  );
  assert.equal(commit(add).status, "synced");
  const paused = readFileSync(plan, "utf8").replace(
    "## Current state\n\n",
    '## Current state\n\n<!-- orch:paused {"b": "Hold"} -->\n',
  );
  assert.equal(commit(paused).status, "synced");
  const closed = readFileSync(plan, "utf8").replace(
    "## Current state\n\n",
    "## Current state\n\n<!-- orch:closed bye -->\n",
  );
  assert.equal(commit(closed).status, "synced");
  const reopened = readFileSync(plan, "utf8").replace("<!-- orch:closed bye -->\n", "");
  assert.equal(commit(reopened).status, "synced");

  const finalText = readFileSync(plan, "utf8");
  assert.ok(finalText.includes("orch:paused"));
  assert.ok(!finalText.includes("orch:closed"));
  assert.equal(sync().status, 0);
  assert.equal(readFileSync(plan, "utf8").split("Second").length - 1, 1);
});
