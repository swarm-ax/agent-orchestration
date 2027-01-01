import assert from "node:assert/strict";
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import * as fs from "node:fs";
import { dirname, join } from "node:path";
import { test, type TestContext } from "node:test";

import type { Exec } from "../../core/git-exec.ts";
import { row, scratch } from "./swarmready-adapter-fixture.process.test.ts";
import { retireWorktrees, type SwarmreadyRow } from "./swarmready-adapter.ts";

type Seen = { report: Awaited<ReturnType<typeof retireWorktrees>> } & {
  ran: SpawnSyncReturns<string>;
  /** Bytes the run's private directory holds once the ownership command ended. */
  stored: number;
};

/** A retire whose scripted `swarmready` really runs the ownership argv, with `script` as `orch`. */
async function withOwnership(
  t: TestContext,
  script: string,
  {
    ownership = "unknown",
    dirMode = 0o700,
    others = [] as SwarmreadyRow[],
    path = undefined as string | undefined,
    sessionsCommand = undefined as string | undefined,
  } = {},
): Promise<Seen> {
  const { repo, assetsFile, env, dir } = scratch(t);
  const fake = join(dir, "fake orch");
  fs.writeFileSync(fake, `#!/bin/sh\n${script}\n`, { mode: 0o755 });
  let ran: SpawnSyncReturns<string> | undefined;
  let stored = 0;
  const exec: Exec = ({ args, env: childEnv }) => {
    const config = args[args.indexOf("--ownership") + 1] ?? "";
    const { command } = JSON.parse(fs.readFileSync(config, "utf8")) as { command: string[] };
    const rest = command.slice(command.indexOf("worktrees"));
    const own = dirname(config);
    fs.chmodSync(own, dirMode);
    ran = spawnSync(fake, rest, { env: childEnv, encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
    fs.chmodSync(own, 0o700);
    for (const name of fs.readdirSync(own)) {
      const stat = fs.statSync(join(own, name));
      if (stat.isFile()) stored += stat.size;
    }
    const data = [row("/w/a", { reason: "unknown-orchestration-owner", ownership }), ...others];
    const stdout = Buffer.from(JSON.stringify({ data, error: null }));
    return { kind: "exit", status: 0, stdout, stderr: Buffer.alloc(0) };
  };
  const report = await retireWorktrees({
    repoDir: repo,
    assetsFile,
    env: { ...env, AO_WORKTREES_SESSIONS_COMMAND: sessionsCommand },
    ...(path === undefined ? {} : { path }),
    operation: "preview",
    mode: "manual",
    platform: "linux",
    exec,
    locate: () => Promise.resolve({ ok: true, path: "/bin/swarmready", source: "cache" }),
  });
  assert.ok(ran !== undefined);
  return { report, ran, stored };
}

void test("the line never repeats what the ownership command printed", async (t) => {
  const { report } = await withOwnership(
    t,
    `echo 'ownership: sessions: Unexpected token, "token=hunter2" is not valid JSON' >&2; exit 1`,
  );
  assert.ok(!(report.line ?? "").includes("hunter2"), report.line);
});

void test("a private directory that takes no new file leaves the ownership query alone", async (t) => {
  const { ran } = await withOwnership(t, "printf answer", { dirMode: 0o500 });
  assert.deepEqual([ran.status, ran.stdout], [0, "answer"]);
});

void test("what the ownership command prints on stderr is not stored without a bound", async (t) => {
  const { ran, stored } = await withOwnership(
    t,
    "head -c 1048576 /dev/zero >&2; printf answer; exit 3",
  );
  assert.deepEqual([ran.status, ran.stdout], [3, "answer"]);
  assert.ok(stored < 65_536, String(stored));
});

void test("an ownership command that never completed gets a diagnostic", async (t) => {
  const { report } = await withOwnership(t, "exit 1");
  assert.equal(
    report.line,
    "action: ownership command did not report completion (failed to start, exited early or timed out); run orch worktrees ownership --repo-dir DIR --json with the same options",
  );
  assert.ok(!report.line.includes("/"), report.line);
});

void test("an unrelated row cannot suppress an ownership failure", async (t) => {
  const others = [row("/w/b", { verdict: "already-retired", reason: "already-retired" })];
  const { report } = await withOwnership(t, "exit 1", { others });
  assert.ok(
    report.line?.includes("ownership command did not report completion") === true,
    report.line,
  );
});

void test("a usable ownership answer with an exporter adds no line", async (t) => {
  const { report } = await withOwnership(t, "echo warning >&2", {
    ownership: "snapshot",
    sessionsCommand: '["exporter"]',
  });
  assert.equal(report.line, undefined);
});

void test("the default without an exporter keeps the checkout and explains how to configure it", async (t) => {
  const { report } = await withOwnership(t, "exit 0", { ownership: "snapshot" });
  assert.equal(report.rows[0]?.reason, "unknown-orchestration-owner");
  assert.equal(report.retired, 0);
  assert.equal(report.ok, true);
  const line = report.line ?? "";
  assert.ok(line.includes("sessions exporter missing"));
  assert.ok(
    line.includes(
      `export AO_WORKTREES_SESSIONS_COMMAND='["swarmready","worktree","sessions","--harness","t3","--lookup-timeout-ms","60000"]'`,
    ),
  );
  assert.ok(line.includes("For another harness, configure its exporter"));
  assert.ok(line.includes("orch worktrees ownership --help"));
  assert.ok(line.includes("exact checkout ownership evidence"));
  assert.ok(line.includes("orch worktrees --retire --path DIR"));
});

void test("an unregistered path shows its next command before a failing ownership source", async (t) => {
  const path = "/w/missing";
  const { report } = await withOwnership(
    t,
    ': > "$AO_INTERNAL_WORKTREE_OWNERSHIP_STATUS/sessions"',
    {
      path,
      sessionsCommand: '["exporter"]',
      others: [
        row(path, { reason: "registration-missing", next: "git worktree list --porcelain" }),
      ],
    },
  );
  assert.equal(report.line, "action: registration-missing. Run git worktree list --porcelain");
  assert.equal(report.failed, true);
  assert.equal(report.retired, 0);
});

void test("a failed ownership source keeps the scoped checkout and explains the failure", async (t) => {
  const path = "/w/a";
  const { report } = await withOwnership(
    t,
    ': > "$AO_INTERNAL_WORKTREE_OWNERSHIP_STATUS/sessions"',
    {
      path,
      sessionsCommand: '["exporter"]',
    },
  );
  assert.deepEqual(report.rows, [
    row(path, { reason: "unknown-orchestration-owner", ownership: "unknown" }),
  ]);
  assert.equal(report.failed, true);
  assert.equal(report.retired, 0);
  assert.ok((report.line ?? "").includes("ownership check failed"), report.line);
});
