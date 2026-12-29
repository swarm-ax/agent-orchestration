import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { pythonRegex } from "../../parity/regex.ts";
import { repository } from "./ownership.ts";

// Envelope and claim fields pinned to ownership.v1.schema.json at SwarmReady tools-v0.13.0.
type Snapshot = {
  repo: string;
  complete: boolean;
  valid_until: string;
  observed_at: string;
  sources: { id: string; status: string }[];
  claims: object[];
};

function fixture(t: TestContext) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-ownership-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "repo");
  const plans = join(root, "plans");
  const ledger = join(root, "ledger.jsonl");
  const sessions = join(root, "sessions.json");
  const env = {
    HOME: root,
    XDG_CONFIG_HOME: join(root, "config"),
    XDG_STATE_HOME: join(root, "state"),
    AO_ENGINE: "node",
    PATH: dirname(process.execPath) + ":" + (process.env.PATH ?? ""),
    AGENT_ORCHESTRATION_ASSETS: join(root, "assets.yaml"),
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd: repo, env, encoding: "utf8", stdio: "pipe" }).trim();
  mkdirSync(repo);
  mkdirSync(plans);
  git("init", "-b", "main");
  git(
    "-c",
    "user.name=Test",
    "-c",
    "user.email=test@example.test",
    "commit",
    "--allow-empty",
    "-m",
    "init",
  );
  writeFileSync(ledger, "");
  const exportSessions = (rows: object[], overrides: object = {}) =>
    writeFileSync(
      sessions,
      JSON.stringify({
        repo,
        observed_at: new Date().toISOString(),
        complete: true,
        sessions: rows,
        ...overrides,
      }),
    );
  const orch = (...args: string[]) =>
    execFileSync(
      resolve(import.meta.dirname, "../../../../bin/orch"),
      ["worktrees", "ownership", "--repo-dir", repo, "--json", ...args],
      { env, encoding: "utf8", stdio: "pipe" },
    );
  return { root, repo, plans, ledger, sessions, env, git, orch, exportSessions };
}

void test("ownership combines the three sources using exact ownership.v1 keys and one locator per claim", (t) => {
  const fx = fixture(t);
  fx.git("remote", "add", "origin", "ssh://git@example.test/owner/repo.git");
  const repo = "example.test/owner/repo";
  const sha = fx.git("rev-parse", "HEAD");
  const plan = join(fx.plans, "sample.md");
  writeFileSync(
    plan,
    "# Sample\n\n## Current state\n\n- Repo: owner/repo\n\n" +
      "| ID | Item | State | Branch | PR / Issue | Head SHA |\n| --- | --- | --- | --- | --- | --- |\n" +
      "| p | Pending item | pending | feature | [PR](https://example.test/owner/repo/pull/12) | " +
      sha +
      " |\n" +
      "| b | Blocked item | blocked | blocked | | |\n" +
      "| c | Finished | done | finished | | |\n",
  );
  writeFileSync(
    plan + ".dispatch.json",
    JSON.stringify({
      ["launch-" + "a".repeat(32)]: {
        item: "p",
        step: "implement",
        state: "running",
        path: fx.repo,
      },
    }),
  );
  writeFileSync(
    fx.ledger,
    [
      { event: "dispatch-check", repo: "owner/repo", run_id: "run", cwd: fx.repo },
      { event: "select-receipt", repo: "owner/repo", run_id: "finished" },
      { event: "complete", repo: "owner/repo", run_id: "finished", outcome: "ok" },
    ]
      .map((row) => JSON.stringify(row) + "\n")
      .join(""),
  );
  fx.exportSessions(
    [
      ...["paused", "waiting", "quota-blocked", "resumable"].map((state) => ({
        id: state,
        state,
        settled: true,
        path: fx.repo,
        admin_dir: join(fx.repo, ".git"),
      })),
      { id: "retry", state: "failed", settled: true, resumable: true, path: fx.repo },
      { id: "finished-session", state: "completed", settled: true, path: fx.repo },
    ],
    { repo },
  );
  const output = JSON.parse(fx.orch("--sessions-file", fx.sessions)) as Snapshot;
  assert.deepEqual(Object.keys(output).sort(), [
    "claims",
    "complete",
    "observed_at",
    "repo",
    "sources",
    "valid_until",
  ]);
  assert.equal(output.repo, repo);
  assert.equal(output.complete, true);
  assert.equal(Date.parse(output.valid_until) - Date.parse(output.observed_at), 900_000);
  assert.deepEqual(
    output.sources,
    ["plans", "ledger", "sessions"].map((id) => ({ id, status: "ok" })),
  );
  assert.deepEqual(output.claims, [
    { owner_ref: "p", state: "active", path: fx.repo },
    { owner_ref: "p", state: "active", branch: "refs/heads/feature" },
    {
      owner_ref: "p",
      state: "active",
      pr: { forge: "example.test", repo, id: "12", head_sha: sha },
    },
    { owner_ref: "b", state: "active", branch: "refs/heads/blocked" },
    { owner_ref: "run", state: "active", path: fx.repo },
    ...["paused", "waiting", "quota-blocked", "resumable"].flatMap((id) => [
      { owner_ref: id, state: "active", path: fx.repo },
      { owner_ref: id, state: "active", admin_dir: join(fx.repo, ".git") },
    ]),
    { owner_ref: "retry", state: "active", path: fx.repo },
    { owner_ref: "finished-session", state: "clear", path: fx.repo },
  ]);
});

for (const [label, damage, source] of [
  ["missing plans", (fx) => rmSync(fx.plans, { recursive: true }), "plans"],
  ["missing ledger", (fx) => rmSync(fx.ledger), "ledger"],
  ["missing sessions", () => {}, "sessions"],
  [
    "partial plans",
    (fx) =>
      writeFileSync(
        join(fx.plans, "partial.md"),
        "## Current state\n| ID | State |\n| --- | --- |\n| only-id |\n",
      ),
    "plans",
  ],
  [
    "open ledger attempt without a checkout locator",
    (fx) => writeFileSync(fx.ledger, '{"event":"select-receipt","repo":"repo","run_id":"open"}\n'),
    "ledger",
  ],
  ["partial ledger", (fx) => writeFileSync(fx.ledger, '{"event":'), "ledger"],
  ["partial sessions", (fx) => fx.exportSessions([], { complete: false }), "sessions"],
  [
    "stale sessions",
    (fx) => fx.exportSessions([], { observed_at: "2020-01-01T00:00:00.000Z" }),
    "sessions",
  ],
  ["unreadable plans", (fx) => mkdirSync(join(fx.plans, "unreadable.md")), "plans"],
  [
    "unreadable ledger",
    (fx) => {
      rmSync(fx.ledger);
      mkdirSync(fx.ledger);
    },
    "ledger",
  ],
  ["unreadable sessions", (fx) => mkdirSync(fx.sessions), "sessions"],
  [
    "unattributed active session",
    (fx) => fx.exportSessions([{ id: "unknown", state: "waiting" }]),
    "sessions",
  ],
] satisfies [string, (fx: ReturnType<typeof fixture>) => void, string][]) {
  void test(`ownership fails closed for ${label}`, (t) => {
    const fx = fixture(t);
    damage(fx);
    const args = source === "sessions" ? ["--sessions-file", fx.sessions] : [];
    const output = JSON.parse(fx.orch(...args)) as Snapshot;
    assert.equal(output.complete, false);
    assert.ok(
      output.sources.some(
        (row: { id: string; status: string }) => row.id === source && row.status === "failed",
      ),
    );
  });
}

for (const repoHeader of [
  "swarm-ax/agent-orchestration.",
  "`swarm-ax/agent-orchestration` (public)",
  "git@github.com:swarm-ax/agent-orchestration",
  "https://github.com/swarm-ax/agent-orchestration.git",
  "other/repo, swarm-ax/agent-orchestration",
]) {
  void test(`ownership recognizes plan repository ${repoHeader}`, (t) => {
    const fx = fixture(t);
    fx.git("remote", "add", "origin", "https://github.com/swarm-ax/agent-orchestration.git");
    writeFileSync(
      join(fx.plans, "review.md"),
      `## Current state\n- Repo: ${repoHeader}\n| ID | State | Branch |\n| --- | --- | --- |\n| item | pending | owned |\n`,
    );
    const output = JSON.parse(fx.orch()) as Snapshot;
    assert.equal(output.complete, true);
    assert.deepEqual(output.claims, [
      { owner_ref: "item", state: "active", branch: "refs/heads/owned" },
    ]);
  });
}

void test("ownership refuses ambiguous headers and ignores malformed tables in explicit foreign plans", (t) => {
  const fx = fixture(t);
  fx.git("remote", "add", "origin", "https://github.com/swarm-ax/agent-orchestration.git");
  const plan = join(fx.plans, "review.md");
  const badTable = "| ID | State |\n| --- | --- |\n| partial |\n";
  writeFileSync(plan, "## Current state\n- Repo: foreign/project\n" + badTable);
  assert.equal((JSON.parse(fx.orch()) as Snapshot).complete, true);
  writeFileSync(
    plan,
    "## Current state\n- Repo: swarm-ax/agent-orchestration Issue: #1062\n" +
      "| ID | State | Branch |\n| --- | --- | --- |\n| item | pending | owned |\n",
  );
  const failed = JSON.parse(fx.orch()) as Snapshot;
  assert.deepEqual(failed.sources[0], { id: "plans", status: "failed" });
  assert.equal(failed.complete, false);
});

void test("ownership applies configured plan states and ledger repo aliases", (t) => {
  const fx = fixture(t);
  writeFileSync(
    fx.env.AGENT_ORCHESTRATION_ASSETS,
    "preferences:\n  board:\n    state_prefixes:\n      done: [hecho]\n  ledger:\n    repo_aliases:\n      t3-alias-123: repo\n",
  );
  writeFileSync(
    join(fx.plans, "review.md"),
    "## Current state\n| ID | State |\n| --- | --- |\n| finished | hecho |\n",
  );
  writeFileSync(
    fx.ledger,
    JSON.stringify({
      event: "dispatch-check",
      repo: "t3-alias-123",
      run_id: "alias",
      path: fx.repo,
    }) + "\n",
  );
  const output = JSON.parse(fx.orch()) as Snapshot;
  assert.equal(output.complete, true);
  assert.deepEqual(output.claims, [{ owner_ref: "alias", state: "active", path: fx.repo }]);
});

void test("ownership keeps the export timestamp and tolerates deleted terminal worktrees", (t) => {
  const fx = fixture(t);
  const observed = new Date(Date.now() - 14 * 60_000).toISOString();
  fx.exportSessions(
    [
      {
        id: "closed",
        state: "closed",
        settled: true,
        path: join(fx.root, "deleted"),
        admin_dir: join(fx.root, "missing-admin"),
      },
    ],
    { observed_at: observed },
  );
  const fresh = JSON.parse(fx.orch("--sessions-file", fx.sessions)) as Snapshot;
  assert.equal(fresh.complete, true);
  assert.deepEqual(fresh.claims, []);
  assert.equal(fresh.observed_at, observed);
  assert.equal(Date.parse(fresh.valid_until) - Date.parse(observed), 900_000);
  const stale = "2020-01-01T00:00:00.000Z";
  fx.exportSessions([], { observed_at: stale });
  const expired = JSON.parse(fx.orch("--sessions-file", fx.sessions)) as Snapshot;
  assert.equal(expired.complete, false);
  assert.equal(expired.observed_at, stale);
  assert.equal(Date.parse(expired.valid_until) - Date.parse(stale), 900_000);
});

const swarmready = process.env.SWARMREADY_0_13 ?? "swarmready";

function swarmreadyVersion(): string | undefined {
  const found = spawnSync("sh", ["-c", 'command -v "$1"', "sh", swarmready], { encoding: "utf8" });
  if (found.status !== 0) return undefined;
  const path = realpathSync(found.stdout.trim());
  try {
    return (
      JSON.parse(readFileSync(resolve(path, "../../package.json"), "utf8")) as { version: string }
    ).version;
  } catch {
    return spawnSync(swarmready, ["--version"], { encoding: "utf8" }).stdout.match(
      pythonRegex(String.raw`\b\d+\.\d+\.\d+\b`, "u"),
    )?.[0];
  }
}

void test("SwarmReady 0.13.0 preview accepts fresh ownership and rejects incomplete ownership", (t) => {
  if (swarmreadyVersion() !== "0.13.0") {
    assert.equal(
      process.env.SWARMREADY_0_13,
      undefined,
      "SWARMREADY_0_13 must name the 0.13.0 executable",
    );
    t.skip("SwarmReady 0.13.0 is unavailable on PATH");
    return;
  }
  const fx = fixture(t);
  const owned = join(fx.root, "owned");
  const clear = join(fx.root, "clear");
  fx.git("remote", "add", "origin", join(fx.root, "offline.git"));
  fx.git("update-ref", "refs/remotes/origin/main", "HEAD");
  fx.git("worktree", "add", "--detach", owned);
  fx.git("worktree", "add", "--detach", clear);
  fx.exportSessions([{ id: "delegate", state: "paused", path: owned }]);
  const file = join(fx.root, "snapshot.json");
  const config = join(fx.root, "ownership.json");
  writeFileSync(file, fx.orch("--sessions-file", fx.sessions), { mode: 0o600 });
  writeFileSync(
    config,
    JSON.stringify({
      file,
      repo: fx.repo,
      requiredSources: ["plans", "ledger", "sessions"],
      maxAgeMs: 900_000,
    }),
    { mode: 0o600 },
  );
  const userConfig = join(fx.root, "retire-config.json");
  writeFileSync(userConfig, JSON.stringify({ retire: "advise", containers: "none" }), {
    mode: 0o600,
  });
  function preview() {
    const stdout = execFileSync(
      swarmready,
      [
        "worktree",
        "retire",
        "--repo-dir",
        fx.repo,
        "--detached",
        "--mode",
        "advise",
        "--ownership",
        config,
        "--user-config",
        userConfig,
        "--min-idle-hours",
        "0",
        "--remote-reachability",
        "local-tracking",
        "--json",
      ],
      { env: fx.env, cwd: fx.root, encoding: "utf8", stdio: "pipe" },
    );
    return (
      JSON.parse(stdout) as {
        data: { path: string; verdict: string; reason: string; ownership: string }[];
      }
    ).data;
  }
  const fresh = preview();
  assert.equal(fresh.length, 2);
  assert.ok(
    fresh.every((row) => row.ownership === "snapshot"),
    JSON.stringify(fresh),
  );
  const protectedRow = fresh.find((row) => row.path === owned);
  assert.equal(protectedRow?.verdict, "keep");
  const clearRow = fresh.find((row) => row.path === clear);
  // SwarmReady checks host process visibility before applying the accepted snapshot.
  if (clearRow?.verdict === "retire") {
    assert.equal(protectedRow.reason, "active-orchestration-owner");
  } else {
    assert.equal(clearRow?.reason, "unknown-checkout-process");
    t.diagnostic("Host process visibility protected both checkouts before ownership matching");
  }
  fx.exportSessions([], { complete: false });
  writeFileSync(file, fx.orch("--sessions-file", fx.sessions));
  const incomplete = preview();
  assert.equal(incomplete.length, 2);
  assert.ok(
    incomplete.every((row) => row.verdict === "keep" && row.ownership === "unknown"),
    JSON.stringify(incomplete),
  );
  assert.ok(existsSync(owned) && existsSync(clear));
});

void test("ownership retains ledger claims when origin still uses the aliased name", (t) => {
  const fx = fixture(t);
  fx.git("remote", "add", "origin", "https://github.com/swarm-ax/swarmlint.git");
  writeFileSync(
    fx.env.AGENT_ORCHESTRATION_ASSETS,
    "preferences:\n  ledger:\n    repo_aliases:\n      swarmlint: swarmready\n",
  );
  writeFileSync(
    fx.ledger,
    JSON.stringify({
      event: "dispatch-check",
      repo: "swarmlint",
      run_id: "legacy",
      path: fx.repo,
    }) + "\n",
  );
  const output = JSON.parse(fx.orch()) as Snapshot;
  assert.equal(output.complete, true);
  assert.deepEqual(output.claims, [{ owner_ref: "legacy", state: "active", path: fx.repo }]);
});

void test("ownership retains qualified plan claims under the old repository name", (t) => {
  const fx = fixture(t);
  fx.git("remote", "add", "origin", "https://github.com/swarm-ax/swarmready.git");
  writeFileSync(
    fx.env.AGENT_ORCHESTRATION_ASSETS,
    "preferences:\n  ledger:\n    repo_aliases:\n      swarmlint: swarmready\n",
  );
  writeFileSync(
    join(fx.plans, "old.md"),
    "## Current state\n- Repo: swarm-ax/swarmlint\n" +
      "| ID | State | Branch |\n| --- | --- | --- |\n| old | pending | owned |\n",
  );
  const output = JSON.parse(fx.orch()) as Snapshot;
  assert.equal(output.complete, true);
  assert.deepEqual(output.claims, [
    { owner_ref: "old", state: "active", branch: "refs/heads/owned" },
  ]);
});

for (const [origin, header] of [
  ["swarmready", "swarm-ax/swarmlint.git"],
  ["swarmlint", "https://github.com/swarm-ax/swarmready.git/"],
  ["swarmlint", "https://github.com/swarm-ax/swarmready.git"],
]) {
  void test(`ownership matches the aliased origin ${origin} to ${header}`, (t) => {
    const fx = fixture(t);
    fx.git("remote", "add", "origin", `https://github.com/swarm-ax/${origin}.git`);
    writeFileSync(
      fx.env.AGENT_ORCHESTRATION_ASSETS,
      "preferences:\n  ledger:\n    repo_aliases:\n      swarmlint: swarmready\n",
    );
    writeFileSync(
      join(fx.plans, "renamed.md"),
      `## Current state\n- Repo: ${header}\n` +
        "| ID | State | Branch |\n| --- | --- | --- |\n| item | pending | owned |\n",
    );
    const output = JSON.parse(fx.orch()) as Snapshot;
    assert.equal(output.complete, true);
    assert.deepEqual(output.claims, [
      { owner_ref: "item", state: "active", branch: "refs/heads/owned" },
    ]);
  });
}

void test("a carriage return in the git common directory name is preserved", (t) => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "orch-ownership-cr-")));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const repo = join(root, "cr\rrepo");
  execFileSync("git", ["init", repo], { stdio: "pipe" });
  assert.equal(repository(repo), repo);
});
