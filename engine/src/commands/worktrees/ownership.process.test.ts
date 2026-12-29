import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

import { fixture, type Snapshot } from "./ownership-fixture.test.ts";
import { printedPath, repository, text } from "./ownership-source.ts";

void test("cached text validator rejects blank, NUL, CR and LF strings across repeated calls", () => {
  for (let i = 0; i < 3; i++) {
    assert.equal(text("ok"), true);
    assert.equal(text("with unicode \u00e9"), true);
    assert.equal(text(""), false);
    assert.equal(text("   \t"), false);
    assert.equal(text("a\0b"), false);
    assert.equal(text("a\rb"), false);
    assert.equal(text("a\nb"), false);
    assert.equal(text(123), false);
    assert.equal(text(null), false);
  }
});

void test("a missing Git path decodes as empty output", () => {
  assert.equal(printedPath(new Uint8Array(0)), "");
});

void test("ownership resolves empty Git path output against the working directory", (t) => {
  const fx = fixture(t);
  const bin = join(fx.root, "bin");
  mkdirSync(bin);
  writeFileSync(
    join(bin, "git"),
    '#!/bin/sh\n[ "$*" != "rev-parse --path-format=absolute --git-common-dir" ] || exit 0\n' +
      'PATH=${PATH#*:} exec git "$@"\n',
    { mode: 0o755 },
  );
  fx.env.PATH = `${bin}:${fx.env.PATH ?? ""}`;
  const result = JSON.parse(fx.orch()) as Snapshot;
  assert.equal(result.repo, dirname(realpathSync(".")));
});

// Envelope and claim fields pinned to ownership.v1.schema.json at SwarmReady tools-v0.20.0.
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
      {
        event: "dispatch-check",
        result: "ok",
        repo: "owner/repo",
        run_id: "run",
        cwd: fx.repo,
      },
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
    "unclaimed",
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
  ["partial ledger", (fx) => writeFileSync(fx.ledger, '{"event":'), "ledger"],
  [
    "malformed irrelevant ledger event",
    (fx) => writeFileSync(fx.ledger, '{"event":"usage", broken\n'),
    "ledger",
  ],
  ["non-object ledger row", (fx) => writeFileSync(fx.ledger, "[1,2,3]\n"), "ledger"],
  ["missing ledger event", (fx) => writeFileSync(fx.ledger, '{"foo":1}\n'), "ledger"],
  [
    "invalid UTF-8 ledger",
    (fx) => writeFileSync(fx.ledger, Buffer.from([0x7b, 0xff, 0x0a])),
    "ledger",
  ],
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
      result: "ok",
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
      result: "ok",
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
