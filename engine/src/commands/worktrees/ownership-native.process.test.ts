import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";

import { fixture, type Snapshot } from "./ownership-fixture.test.ts";
import { sessionsCommandEnv } from "./ownership-source.ts";

type Fixture = ReturnType<typeof fixture>;
function store(fx: Fixture) {
  const file = join(fx.root, "state.sqlite");
  const db = new DatabaseSync(file);
  const p = "orchestration_v2_projection_";
  db.exec(`
    CREATE TABLE projection_projects(project_id, workspace_root, tracked_folders_json, deleted_at);
    CREATE TABLE ${p}threads(thread_id, project_id, archived_at, deleted_at, payload_json, title);
    CREATE TABLE ${p}runs(run_id, thread_id, ordinal, status);
    CREATE TABLE ${p}provider_threads(thread_id, status, payload_json);
    CREATE TABLE ${p}subagents(thread_id, child_thread_id, origin, status, completion_delivery_state);
    CREATE TABLE ${p}runtime_requests(thread_id, status);
    CREATE TABLE pending_settle_scripts(thread_id);
  `);
  db.prepare("INSERT INTO projection_projects VALUES ('local', ?, '[]', NULL)").run(fx.repo);
  fx.env[sessionsCommandEnv] = JSON.stringify([
    fx.env.AO_SWARMREADY_BIN,
    "worktree",
    "sessions",
    "--harness",
    "t3",
    "--state",
    file,
  ]);
  const insert = db.prepare(`INSERT INTO ${p}threads VALUES (?, ?, ?, NULL, ?, 'private title')`);
  return {
    db,
    reset: () => db.exec(`DELETE FROM ${p}threads; DELETE FROM ${p}subagents`),
    add(id: string, project: string, worktreePath: string | null, closed = false, branch = "foo") {
      insert.run(
        id,
        project,
        closed ? "2025-01-01T00:00:00.000Z" : null,
        JSON.stringify({ worktreePath, branch }),
      );
    },
  };
}
function preview(fx: Fixture) {
  const ownership = join(fx.root, "ownership.json");
  const file = join(fx.root, "snapshot.json");
  const user = join(fx.root, "user.json");
  writeFileSync(
    user,
    JSON.stringify({
      containers: "none",
      linuxProcessVisibility: "same-uid-visible",
      darwinProcessVisibility: "same-uid-visible",
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    ownership,
    JSON.stringify({
      repo: "github.com/example/fixture",
      requiredSources: ["plans", "ledger", "sessions"],
      maxAgeMs: 900000,
      file,
    }),
    { mode: 0o600 },
  );
  fx.git("config", "remote.origin.url", "https://github.com/example/fixture");
  writeFileSync(join(fx.root, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o700 });
  fx.env.PATH = fx.root + ":" + (fx.env.PATH ?? "");
  fx.git("update-ref", "refs/remotes/origin/main", "HEAD");
  return async (snapshot: Snapshot) => {
    writeFileSync(file, JSON.stringify(snapshot), { mode: 0o600 });
    const output = execFileSync(
      fx.env.AO_SWARMREADY_BIN ?? "",
      [
        "worktree",
        "retire",
        "--repo-dir",
        fx.repo,
        "--github-repo",
        "example/fixture",
        "--default-branch",
        "main",
        "--ownership",
        ownership,
        "--branch-publication",
        "remote-reachable",
        "--remote-reachability",
        "local-tracking",
        "--min-idle-hours",
        "0",
        "--user-config",
        user,
        ...(process.platform === "linux" ? ["--process-visibility", "same-uid-visible"] : []),
        "--json",
      ],
      { env: fx.env, cwd: fx.root, encoding: "utf8" },
    );
    const { data } = JSON.parse(output) as {
      data: { path: string; reason: string; verdict: string }[];
    };
    // Some shared runners cannot inspect every same-UID process. Gate 55 then
    // precedes ownership. Still check the exact snapshot with the pinned reader.
    if (data.some((row) => row.reason === "unknown-checkout-process")) {
      const module = "../../../node_modules/@swarm-ax/swarmready-tools/dist/worktree/ownership.js";
      const { ownershipPass } = (await import(module)) as {
        ownershipPass(
          this: void,
          options: { repo: string; ownership: string },
          length: number,
        ): Promise<{ check(candidate: { entry: { branch: string }; target: string }): string }>;
      };
      const pass = await ownershipPass({ repo: fx.repo, ownership }, 40);
      return (path: string, reason: string) => {
        assert.equal(data.find((row) => row.path === path)?.verdict, "keep", output);
        const branch = fx.git("-C", path, "branch", "--show-current");
        assert.equal(
          pass.check({ entry: { branch }, target: path }),
          reason === "eligible" ? "clear" : reason.split("-")[0],
        );
      };
    }
    return (path: string, reason: string) => {
      const row = data.find((r) => r.path === path);
      assert.deepEqual(
        [row?.verdict, row?.reason],
        [reason === "eligible" ? "retire" : "keep", reason],
        output,
      );
    };
  };
}
void test("pinned sessions and retirement preview agree on local, external and unattributed checkouts", async (t) => {
  const fx = fixture(t);
  // The consumer refuses lock directories below /tmp on Linux.
  if (process.platform === "linux" && fx.root.startsWith("/tmp/")) {
    const state = mkdtempSync(join(homedir(), ".orch-ownership-"));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    fx.env.XDG_STATE_HOME = state;
  }
  const w = join(fx.root, "linked"),
    shell = join(fx.root, "shell");
  fx.git("worktree", "add", "-b", "topic", w);
  fx.git("worktree", "add", "-b", "foo", shell);
  const sessions = store(fx);
  t.after(() => sessions.db.close());
  const inspect = preview(fx);
  const unknown = "unknown-orchestration-owner",
    active = "active-orchestration-owner";
  const plan = (id: string) =>
    writeFileSync(
      join(fx.plans, "work.md"),
      "## Current state\n| ID | State | Threads |\n| --- | --- | --- |\n| a | in progress | " +
        id +
        " |\n",
    );
  function check(unclaimed: string, expected: object[], complete = true) {
    const snapshot = JSON.parse(fx.orch()) as Snapshot;
    assert.equal(snapshot.complete, complete, JSON.stringify(snapshot));
    if (!complete) assert.deepEqual(snapshot.sources[0], { id: "plans", status: "failed" });
    assert.equal(snapshot.unclaimed, unclaimed);
    assert.deepEqual(snapshot.claims, expected);
    return inspect(snapshot);
  }
  const clear = [{ owner_ref: "w", state: "clear", path: w }];
  const located = (owner_ref: string) => [
    { owner_ref, state: "active", path: w },
    { owner_ref, state: "active", branch: "refs/heads/topic" },
  ];
  // 1–2. Closed checkout alone and alongside a closed coordinator.
  sessions.add("w", "local", w, true, "topic");
  const idle = await check("unknown", clear);
  idle(w, "eligible");
  idle(shell, unknown);
  sessions.add("idle", "local", null, true);
  (await check("unknown", clear))(w, "eligible");
  // 3–5. Both kinds of live thread protect shell work, including branch reuse.
  sessions.reset();
  sessions.add("live", "local", null);
  (await check("unknown", []))(shell, unknown);
  sessions.reset();
  sessions.add("w", "local", w, false, "topic");
  const busy = await check("unknown", located("w"));
  busy(w, active);
  busy(shell, unknown);
  sessions.reset();
  sessions.add("w", "local", w, true);
  sessions.add("live", "local", null);
  (await check("unknown", clear))(shell, unknown);
  // 6–8. A requested external coordinator and its repo-local child.
  sessions.reset();
  plan("external");
  sessions.add("external", "other", fx.root, false, "private");
  (await check("unknown", []))(shell, unknown);
  sessions.add("w", "local", w, true);
  (await check("unknown", clear))(w, "eligible");
  sessions.reset();
  sessions.add("external", "other", w, false, "topic");
  (await check("unknown", located("external")))(w, active);
  sessions.reset();
  sessions.add("external", "other", null);
  sessions.db.exec(
    "INSERT INTO orchestration_v2_projection_subagents VALUES ('external','child','delegated','running','pending')",
  );
  sessions.add("child", "other", w, false, "topic");
  (await check("unknown", located("child")))(w, active);
  // 9. An external closed thread adds no activity of its own.
  sessions.reset();
  sessions.add("external", "other", null, true);
  (await check("unknown", []))(shell, unknown);
  sessions.add("live", "local", null);
  (await check("unknown", []))(shell, unknown);
  // 10. An unresolvable plan overrides even an explicit clear.
  sessions.reset();
  sessions.add("w", "local", w, true);
  plan("missing");
  const failed = await check("unknown", clear, false);
  failed(w, unknown);
  failed(shell, unknown);
});

void test("an item naming no branch or thread only protects unattributed checkouts", async (t) => {
  const fx = fixture(t);
  if (process.platform === "linux" && fx.root.startsWith("/tmp/")) {
    const state = mkdtempSync(join(homedir(), ".orch-ownership-"));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    fx.env.XDG_STATE_HOME = state;
  }
  const w = join(fx.root, "linked"),
    shell = join(fx.root, "shell"),
    planned = join(fx.root, "planned");
  fx.git("worktree", "add", "-b", "topic", w);
  fx.git("worktree", "add", "-b", "foo", shell);
  fx.git("worktree", "add", "-b", "planned", planned);
  const sessions = store(fx);
  t.after(() => sessions.db.close());
  const inspect = preview(fx);
  sessions.add("w", "local", w, true, "topic");
  writeFileSync(
    join(fx.plans, "work.md"),
    "## Current state\n| ID | State | Branch |\n| --- | --- | --- |\n" +
      "| a | in progress | |\n| b | in progress | planned |\n",
  );
  const snapshot = JSON.parse(fx.orch()) as Snapshot;
  assert.deepEqual([snapshot.complete, snapshot.unclaimed], [true, "unknown"]);
  assert.deepEqual(snapshot.claims, [
    { owner_ref: "b", state: "active", branch: "refs/heads/planned" },
    { owner_ref: "w", state: "clear", path: w },
  ]);
  const check = await inspect(snapshot);
  check(planned, "active-orchestration-owner");
  check(shell, "unknown-orchestration-owner");
  check(w, "eligible");
});
