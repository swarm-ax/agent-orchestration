import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { fixture, type Snapshot } from "./ownership-fixture.test.ts";
import { ledgerClaims } from "./ownership-ledger.ts";

type Fixture = ReturnType<typeof fixture>;
const head = "c".repeat(40);
const identity = (kind: string) => ({
  authority: "example.test",
  repo_path: "owner/repo",
  kind,
  item_id: "7",
});
const ago = (hours: number) => new Date(Date.now() - hours * 3_600_000).toISOString();
const remoteFixture = (t: TestContext) => {
  const fx = fixture(t);
  fx.git("remote", "add", "origin", "https://example.test/owner/repo.git");
  return fx;
};
const run = (fx: Fixture, ...args: string[]) => {
  const result = spawnSync(
    resolve(import.meta.dirname, "../../../../bin/orch"),
    ["worktrees", "ownership", "--repo-dir", fx.repo, "--json", ...args],
    { env: fx.env, encoding: "utf8" },
  );
  return { output: JSON.parse(result.stdout) as Snapshot, stderr: result.stderr };
};
const writeLedger = (fx: Fixture, rows: object[]) =>
  writeFileSync(fx.ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
const table = (rows: string) =>
  `## Current state\n| ID | State | Branch |\n| --- | --- | --- |\n${rows}`;
const broken = table("| a | in progress | |\n");
const foreign = "https://example.test/other/shop/pull/4";

for (const [label, content] of [
  ["a fenced foreign link", `\`\`\`\n${foreign}\n\`\`\`\n${broken}`],
  ["an indented foreign link", `Example:\n\n    ${foreign}\n\n${broken}`],
  ["an indented Repo: after the table", `${broken}\nExample:\n\n    Repo: other/shop\n`],
  ["mixed links", `See ${foreign} and https://example.test/owner/repo/pull/1\n${broken}`],
  ["a foreign link and a local branch", `See ${foreign}, then merge into main.\n${broken}`],
  ["a foreign link and a local path", `See ${foreign}; edit src/local.ts\n${broken}`],
  ["a foreign link and the checkout path", `See ${foreign}; work in REPO\n${broken}`],
  ["a foreign link and this repo's name", `See ${foreign}, blocks owner/repo#3\n${broken}`],
] as const) {
  void test(`ownership keeps a plan without Repo: that has ${label}`, (t) => {
    const fx = remoteFixture(t);
    mkdirSync(join(fx.repo, "src"));
    writeFileSync(join(fx.repo, "src/local.ts"), "");
    const plan = join(fx.plans, "p.md");
    writeFileSync(plan, content.replace("REPO", fx.repo));
    const { output, stderr } = run(fx);
    assert.equal(output.complete, false, stderr);
    assert.ok(stderr.includes(`plans: ${plan}:`), stderr);
    if (content.includes(foreign))
      assert.ok(stderr.includes(`action: add a \`Repo:\` line`), stderr);
  });
}

void test("ownership takes no claim from another repository's valid plan without Repo:", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, `See ${foreign}\n${table("| a | in progress | live |\n")}`);
  const pure = run(fx);
  assert.equal(pure.output.complete, true);
  assert.deepEqual(pure.output.claims, []);
  fx.git("branch", "live");
  const mixed = run(fx);
  assert.deepEqual(mixed.output.claims, [
    { owner_ref: "a", state: "active", branch: "refs/heads/live" },
  ]);
  assert.ok(mixed.stderr.includes("action: add a `Repo:` line"), mixed.stderr);
});

void test("ownership ignores an exact marker inside an indented code block", (t) => {
  const fx = fixture(t);
  writeFileSync(join(fx.plans, "notes.md"), "Example:\n\n    <!-- orch:items:start -->\n");
  assert.equal(run(fx).output.complete, true);
});

void test("ownership keeps a receipt's worker claimed after review-round of the selection", (t) => {
  const fx = fixture(t);
  writeLedger(fx, [
    {
      event: "select-receipt",
      repo: "repo",
      role: "reviewer",
      run_id: "s",
      worker_run: "w",
      path: fx.repo,
    },
    { event: "complete", repo: "repo", run_id: "w", outcome: "quota" },
    { event: "review-round", repo: "repo", run_id: "s" },
  ]);
  assert.deepEqual(run(fx).output.claims, [{ owner_ref: "w", state: "active", path: fx.repo }]);
});

void test("ownership never matches a textual ref across different identities", (t) => {
  const fx = remoteFixture(t);
  const opening = {
    event: "review-cap",
    worker_run: "r",
    head,
    ref: "#7",
    ref_identity: identity("pr"),
  };
  const verdict = { event: "review-round", run_id: "m", head, ref: "#7" };
  writeLedger(fx, [opening, { ...verdict, ref_identity: identity("issue") }]);
  assert.equal(run(fx).output.claims.length, 1);
  writeLedger(fx, [opening, { ...verdict, ref_identity: identity("pr") }]);
  assert.deepEqual(run(fx).output.claims, []);
});

void test("ownership lets a complete without run_id end no named run", (t) => {
  const fx = fixture(t);
  const open = { event: "dispatch-check", result: "ok", repo: "repo", ref: "#1", ts: ago(0) };
  const done = { event: "complete", repo: "repo", ref: "#1", outcome: "ok" };
  writeLedger(fx, [{ ...open, run_id: "w" }, done]);
  assert.equal(run(fx).output.complete, false);
  writeLedger(fx, [open, done]);
  assert.equal(run(fx).output.complete, true);
});

void test("ownership opens nothing for an unverified select and its check", (t) => {
  const fx = fixture(t);
  writeLedger(fx, [
    { event: "select-receipt", repo: "repo", run_id: "s", ts: ago(0) },
    {
      event: "select",
      repo: "repo",
      run_id: "s",
      worker_run: "w",
      verified: false,
      path: fx.repo,
      ts: ago(0),
    },
    { event: "dispatch-check", result: "unverified", repo: "repo", ts: ago(0) },
  ]);
  const { output } = run(fx);
  assert.equal(output.complete, true);
  assert.deepEqual(output.claims, []);
});

void test("ownership omits an unlocated run aged exactly 24 h", (t) => {
  const fx = fixture(t);
  const now = Date.parse("2030-01-02T00:00:00.000Z");
  t.mock.timers.enable({ apis: ["Date"], now });
  writeLedger(fx, [
    {
      event: "dispatch-check",
      result: "ok",
      repo: "repo",
      run_id: "w",
      ts: "2030-01-01T00:00:00.000Z",
    },
  ]);
  const config = { ok: true, assets: new Map() } as const;
  assert.deepEqual(ledgerClaims(fx.env.AGENT_ORCHESTRATION_ASSETS, "/x/repo", config), {
    claims: [],
    recentUnlocated: 0,
    first: undefined,
  });
});

const threaded = (thread: string) =>
  `## Current state\n| ID | State | Branch | Threads |\n| --- | --- | --- | --- |\n| a | in progress | | ${thread} |\n`;

void test("ownership leaves an unlocated item to a valid export that lists its thread", (t) => {
  const fx = fixture(t);
  const plan = join(fx.plans, "p.md");
  const listed = [{ id: "t1", state: "running", path: fx.repo }];
  writeFileSync(plan, threaded("t1"));
  assert.equal(run(fx).output.complete, false);
  fx.exportSessions(listed);
  const covered = run(fx, "--sessions-file", fx.sessions);
  assert.equal(covered.output.complete, false, covered.stderr);
  assert.deepEqual(covered.output.sources[0], { id: "plans", status: "ok" });
  assert.ok(covered.stderr.includes(`plans: ${plan}:4: active item a has no`), covered.stderr);
  fx.exportSessions(listed, { complete: false });
  const partial = run(fx, "--sessions-file", fx.sessions);
  assert.ok(partial.stderr.includes("action: "), partial.stderr);
  assert.deepEqual(partial.output.sources[0], { id: "plans", status: "failed" });
});

void test("ownership takes an item's thread from its dispatch receipt", (t) => {
  const fx = fixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| a | in progress | |\n"));
  writeFileSync(
    plan + ".dispatch.json",
    JSON.stringify({
      ["launch-" + "a".repeat(32)]: { item: "a", step: "s", state: "running", thread: "t1" },
    }),
  );
  fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
  assert.equal(run(fx, "--sessions-file", fx.sessions).output.complete, true);
});

for (const [thread, missing] of [
  ["", "no thread"],
  ["gone", "thread gone is not in the sessions export"],
] as const) {
  void test(`ownership blocks an unlocated item with ${missing}`, (t) => {
    const fx = fixture(t);
    const plan = join(fx.plans, "p.md");
    writeFileSync(plan, threaded(thread));
    fx.exportSessions([]);
    const { output, stderr } = run(fx, "--sessions-file", fx.sessions);
    assert.equal(output.complete, false);
    assert.ok(
      stderr.includes(`plans: ${plan}:4: active item a has no ownership locator and ${missing}`),
      stderr,
    );
    assert.ok(stderr.includes(`action: add a Branch or path to item a in ${plan}`), stderr);
  });
}

void test("ownership needs every thread of an unlocated item in the export", (t) => {
  const fx = fixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, threaded("t1, gone"));
  fx.exportSessions([{ id: "t1", state: "running", path: fx.repo }]);
  const { output, stderr } = run(fx, "--sessions-file", fx.sessions);
  assert.equal(output.complete, false);
  assert.ok(stderr.includes("and thread gone is not in the sessions export"), stderr);
});

void test("ownership reports every failing row of a plan with its action", (t) => {
  const fx = fixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(
    plan,
    table("| a | in progress | |\n| b | in progress | bad..name |\n| c | in progress | |\n"),
  );
  const { stderr } = run(fx);
  for (const [line, id] of [
    [4, "a"],
    [5, "b"],
    [6, "c"],
  ]) {
    const found = stderr.split("\n").find((row) => row.includes(`plans: ${plan}:${line}: `));
    assert.ok(found?.includes("action: ") === true, stderr);
    assert.ok(found.includes(` item ${id} in ${plan}`), stderr);
  }
});

for (const [label, content] of [
  ["a symlinked path to this checkout", "work in LINK"],
  ["a symlinked path inside this checkout", "edit LINK/src."],
  ["a bare directory name", "refactor src next"],
  ["a detached worktree's HEAD", "rebase DETACHED first"],
  ["a nested list item naming a branch", "- step\n\n    - merge into main"],
] as const) {
  void test(`ownership keeps a plan without Repo: that names ${label}`, (t) => {
    const fx = remoteFixture(t);
    mkdirSync(join(fx.repo, "src"));
    const link = join(fx.root, "link");
    symlinkSync(fx.repo, link);
    const other = join(fx.root, "other");
    fx.git("worktree", "add", "--detach", other);
    const as = ["-c", "user.name=Test", "-c", "user.email=test@example.test", "-C", other];
    fx.git(...as, "commit", "--allow-empty", "-m", "detached");
    const detached = fx.git("-C", other, "rev-parse", "HEAD");
    writeFileSync(
      join(fx.plans, "p.md"),
      `See ${foreign}\n${content.replace("LINK", link).replace("DETACHED", detached)}\n${broken}`,
    );
    const { output, stderr } = run(fx);
    assert.equal(output.complete, false, stderr);
  });
}

for (const [label, content] of [
  ["a Path cell", "| ID | Path |\n| --- | --- |\n| z | LINK |"],
  ["a quoted path", "work in `LINK/src` next"],
  ["a path mid-sentence", "work in LINK/src, then stop."],
] as const) {
  void test(`ownership keeps a plan whose ${label} is a symlink with spaces`, (t) => {
    const fx = remoteFixture(t);
    mkdirSync(join(fx.repo, "src"));
    const link = join(fx.root, "different alias with space");
    symlinkSync(fx.repo, link);
    writeFileSync(
      join(fx.plans, "p.md"),
      `See ${foreign}\n${content.replace("LINK", link)}\n\n${broken}`,
    );
    const { output, stderr } = run(fx);
    assert.equal(output.complete, false, stderr);
  });
}

void test("ownership reports ragged, duplicate and semantic row failures together", (t) => {
  const fx = fixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(
    plan,
    "## Current state\n| ID | State | Branch | Threads |\n| --- | --- | --- | --- |\n" +
      "| a | in progress | | |\n| b | in progress |\n| c | in progress | bad..name | |\n| d |\n" +
      "| e | pending | | |\n| e | pending | | |\n| - | pending | | |\n",
  );
  const { output, stderr } = run(fx);
  assert.equal(output.complete, false);
  for (const line of [4, 5, 6, 7, 9, 10]) {
    const found = stderr.split("\n").find((row) => row.includes(`plans: ${plan}:${line}: `));
    assert.ok(found?.includes("action: ") === true, `${line}: ${stderr}`);
  }
});

for (const [label, first] of [
  ["a ragged row", "| a | in progress |"],
  ["a duplicated row", "| a | in progress | ok | |"],
] as const) {
  void test(`ownership checks a row that shares its ID with ${label}`, (t) => {
    const fx = fixture(t);
    const plan = join(fx.plans, "p.md");
    writeFileSync(
      plan,
      "## Current state\n| ID | State | Branch | Threads |\n| --- | --- | --- | --- |\n" +
        `${first}\n| a | in progress | bad..name | |\n`,
    );
    const { output, stderr } = run(fx);
    assert.equal(output.complete, false);
    const found = stderr.split("\n").find((row) => row.includes("invalid ownership branch"));
    assert.ok(found?.includes(`plans: ${plan}:5: `) === true, stderr);
    assert.ok(found.includes("action: "), stderr);
  });
}

for (const [label, example] of [
  ["a fenced branch name", "```\nmain\n```"],
  ["an indented local link", "Example:\n\n    https://example.test/owner/repo/pull/1"],
  ["an indented bullet naming a branch", "Example:\n\n    - merge into main"],
  ["an indented numbered local link", "Example:\n\n    1. https://example.test/owner/repo/pull/1"],
  ["a fence indented inside a list", "- a\n  - b\n\n    ```\n    - merge into main\n    ```"],
  ["indented code inside a list item", "- step\n\n      - merge into main"],
  ["indented code after a heading that ends a list", "- step\n# Heading\n\n    merge into main"],
  [
    "indented code after a tabbed heading that ends a list",
    "- step\n#\tHeading\n\n    merge into main",
  ],
] as const) {
  void test(`ownership ignores ${label} when attributing a foreign plan`, (t) => {
    const fx = remoteFixture(t);
    writeFileSync(
      join(fx.plans, "p.md"),
      `See ${foreign}\n\n${example}\n\n${table("| a | in progress | live |\n")}`,
    );
    const { output, stderr } = run(fx);
    assert.equal(output.complete, true, stderr);
    assert.deepEqual(output.claims, []);
  });
}

void test("ownership never ends a worker through its selection's completion", (t) => {
  const fx = fixture(t);
  const opening = {
    event: "select-receipt",
    repo: "repo",
    role: "reviewer",
    run_id: "s",
    worker_run: "w",
    path: fx.repo,
  };
  const done = { event: "complete", repo: "repo", run_id: "s", outcome: "ok" };
  const claim = [{ owner_ref: "w", state: "active", path: fx.repo }];
  writeLedger(fx, [opening, done]);
  assert.deepEqual(run(fx).output.claims, claim);
  writeLedger(fx, [opening, { ...done, role: "implementer", outcome: "quota" }]);
  assert.deepEqual(run(fx).output.claims, claim);
  writeLedger(fx, [opening, { ...done, run_id: "w" }]);
  assert.deepEqual(run(fx).output.claims, []);
});
