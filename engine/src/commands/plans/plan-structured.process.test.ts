import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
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
import { runPlansItem, runPlansPause, runPlansReopen, runPlansResume } from "./entry.ts";
import { editPlan, type PlansEnv } from "./plan-file.ts";

// Ports uncovered structured-plan cases from tests/test_plan_structured.py (#618, PR 5b prep).
// Structured-mode CLI writers (`preferences.plans.state: structured`) still defer to Python
// in `engine/src/host/assets.ts`; these tests exercise the real markdown-mode TS command handlers,
// the `editPlan`/`replaceChecked` boundary, and the `AO_INTERNAL_STREAM=plan-catalog` wire protocol.
const cli = fileURLToPath(new URL("../../cli.ts", import.meta.url));
const HEADER = "# Plan\n\n## Current state\n\n";
const TABLE =
  HEADER +
  "| ID | Item | State | PR / issue | Needs owner | Note | Updated | After | Threads |\n" +
  "| --- | --- | --- | --- | --- | --- | --- | --- | --- |\n" +
  "| a | Seed | pending | #1 | no |  |  |  |  |\n\n" +
  "## History\n- x\n";
const EDIT = "Edited outside orch.\n";

type CommitStatus = { status: string; digest?: string; reason?: string; adopted?: boolean };

function fixture(t: TestContext, text = TABLE) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-plan-structured-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = join(root, "home");
  mkdirSync(home);
  const plans = join(root, "plans");
  mkdirSync(plans);
  const plan = join(plans, "sample.md");
  const catalog = join(plans, "sample.catalog.sqlite");
  const assets = join(root, "config", "assets.yaml");
  mkdirSync(join(root, "config"));
  writeFileSync(plan, text, "utf8");
  const env: Record<string, string> = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    XDG_CONFIG_HOME: join(home, ".config"),
    AGENT_ORCHESTRATION_ASSETS: assets,
    TMPDIR: tmpdir(),
  };
  const plansEnv: PlansEnv = { cwd: root, home, repoRoot: root, assetsPath: assets, env };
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
  return { root, plans, plan, catalog, assets, env, plansEnv, sync, commit };
}

void test("editPlan boundary keeps an external edit made after its read", (t) => {
  // Real pause/resume/reopen handlers have no `_atomic_text` fault-injection hook, so the
  // mid-write race is exercised at the shared `editPlan` -> `replaceChecked` boundary directly.
  const { plan, plansEnv } = fixture(t);
  const before = readFileSync(plan, "utf8");
  assert.throws(
    () =>
      editPlan(plansEnv, plan, (viewed) => ({
        result: { status: "handled", exitCode: 0, stdout: "ok\n", stderr: "" },
        lines: [...viewed.lines, "writer line\n"],
        commit: (write) => {
          appendFileSync(plan, EDIT, "utf8");
          return write();
        },
      })),
    { message: "Markdown changed before projection replace" },
  );
  assert.equal(readFileSync(plan, "utf8"), before + EDIT);

  // Exercise the real pause, resume, close and reopen TS command handlers on the same plan.
  const paused = runPlansPause(["--plan", plan, "--item", "a", "--reason", "Hold"], plansEnv);
  assert.equal(paused.status === "handled" && paused.exitCode, 0);
  const resumed = runPlansResume(["--plan", plan, "--item", "a"], plansEnv);
  assert.equal(resumed.status === "handled" && resumed.exitCode, 0);
  const closed = runPlansReopen(["close", plan, "--note", "bye"], plansEnv);
  assert.equal(closed.status === "handled" && closed.exitCode, 0);
  const reopened = runPlansReopen(["reopen", plan], plansEnv);
  assert.equal(reopened.status === "handled" && reopened.exitCode, 0);
  assert.ok(readFileSync(plan, "utf8").includes(EDIT));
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

void test("plan-catalog commit stream rejects a stale base digest after an external edit and sync recovers", (t) => {
  // Catalog-protocol check (`AO_INTERNAL_STREAM=plan-catalog`); structured-mode CLI writers
  // (`pause`/`resume`/`reopen`) still defer to Python in `engine/src/host/assets.ts`.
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

void test("hand edits are adopted across real item updates and markdown-mode runPlansItem leaves the catalog untouched", (t) => {
  const { plan, catalog, assets, plansEnv, commit, sync } = fixture(t);
  const running = TABLE.replace("| a | Seed | pending |", "| a | Seed | running |");
  assert.equal(commit(running).status, "synced");

  const handEdited = readFileSync(plan, "utf8").replace("| Seed |", "| Hand edit |");
  writeFileSync(plan, handEdited, "utf8");

  const done = handEdited.replace("| a | Hand edit | running |", "| a | Hand edit | done |");
  const adopted = commit(done);
  assert.equal(adopted.status, "synced");
  assert.equal(adopted.adopted, true);
  assert.ok(readFileSync(plan, "utf8").includes("| a | Hand edit | done |"));
  assert.equal(sync().status, 0);

  writeFileSync(assets, "preferences:\n  plans:\n    state: markdown\n", "utf8");
  const beforeMtime = statSync(catalog, { bigint: true }).mtimeNs;
  const beforeBytes = readFileSync(catalog);
  const result = runPlansItem([plan, "a", "--note", "third"], plansEnv);
  assert.equal(result.status === "handled" && result.exitCode, 0);
  assert.ok(readFileSync(plan, "utf8").includes("third"));
  assert.equal(statSync(catalog, { bigint: true }).mtimeNs, beforeMtime);
  assert.deepEqual(readFileSync(catalog), beforeBytes);
});

void test("real item, pause, close and reopen command outputs keep the catalog in step", (t) => {
  const { plans, plan, plansEnv, commit, sync } = fixture(t);
  assert.equal(sync().status, 0);

  // Produce every transition with the real TS command handlers on a sibling draft file,
  // then commit those exact bytes through the `plan-catalog` stream.
  const draft = join(plans, "draft.md");
  const commitFromCommand = (run: () => ReturnType<typeof runPlansItem>) => {
    const baseBytes = readFileSync(plan);
    writeFileSync(draft, baseBytes);
    const out = run();
    assert.equal(out.status === "handled" && out.exitCode, 0, JSON.stringify(out));
    const committed = commit(readFileSync(draft, "utf8"), digest(baseBytes));
    assert.equal(committed.status, "synced");
    return out;
  };

  const added = commitFromCommand(() =>
    runPlansItem([draft, "Second", "--new", "--json"], plansEnv),
  );
  assert.equal(added.status, "handled");
  const itemId = (JSON.parse(added.stdout) as { data: { id: string } }).data.id;
  commitFromCommand(() =>
    runPlansPause(["--plan", draft, "--item", itemId, "--reason", "Hold"], plansEnv),
  );
  commitFromCommand(() => runPlansReopen(["close", draft, "--note", "bye"], plansEnv));
  assert.ok(readFileSync(plan, "utf8").includes("orch:closed"));
  commitFromCommand(() => runPlansReopen(["reopen", draft], plansEnv));

  const finalText = readFileSync(plan, "utf8");
  assert.ok(finalText.includes("orch:paused"));
  assert.ok(!finalText.includes("orch:closed"));
  assert.equal(sync().status, 0);
  assert.equal(readFileSync(plan, "utf8").split("Second").length - 1, 1);
});
