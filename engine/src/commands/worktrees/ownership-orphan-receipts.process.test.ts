import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";

import { fixture, type Snapshot } from "./ownership-fixture.test.ts";
import { sessionsCommandEnv } from "./ownership-source.ts";

type Fixture = ReturnType<typeof fixture>;

const orch = resolve(import.meta.dirname, "../../../../bin/orch");
const table = (rows: string) =>
  `## Current state\n| ID | State | Branch |\n| --- | --- | --- |\n${rows}`;
const key1 = "launch-" + "a".repeat(32);
const key2 = "launch-" + "b".repeat(32);
const foreign = "https://example.test/other/shop/pull/4";

function run(fx: Fixture, args: string[] = [], command?: string) {
  const result = spawnSync(
    orch,
    ["worktrees", "ownership", "--repo-dir", fx.repo, "--json", ...args],
    {
      env: command === undefined ? fx.env : { ...fx.env, [sessionsCommandEnv]: command },
      encoding: "utf8",
    },
  );
  assert.equal(result.status, 0, result.stderr);
  return { output: JSON.parse(result.stdout) as Snapshot, stderr: result.stderr };
}

function remoteFixture(t: TestContext) {
  const fx = fixture(t);
  fx.git("remote", "add", "origin", "https://example.test/owner/repo.git");
  const exportSessions = (rows: object[], overrides: object = {}) =>
    fx.exportSessions(rows, { repo: "example.test/owner/repo", ...overrides });
  return { ...fx, exportSessions };
}

function writeReceipts(plan: string, receipts: Record<string, unknown>) {
  writeFileSync(plan + ".dispatch.json", JSON.stringify(receipts));
}

function failClosed(fx: Fixture, plan: string, key: string, itemLabel: string, args: string[]) {
  const { output, stderr } = run(fx, args);
  assert.equal(output.complete, false, stderr);
  assert.deepEqual(output.sources[0], { id: "plans", status: "failed" });
  const receiptFile = `${plan}.dispatch.json`;
  assert.ok(stderr.includes(`receipt ${key} in ${receiptFile}`), stderr);
  assert.ok(stderr.includes(`missing item ${itemLabel}`), stderr);
  assert.ok(stderr.includes(`action: restore item ${itemLabel} to ${plan}`), stderr);
  return stderr;
}

void test("orphan receipt without own locators delegates with valid canonical repo or omitted repo", (t) => {
  for (const [label, extra] of [
    ["owner/repo", { repo: "owner/repo" }],
    ["owner/repo.git", { repo: "owner/repo.git" }],
    ["https://example.test/owner/repo", { repo: "https://example.test/owner/repo" }],
    ["https://example.test/owner/repo.git", { repo: "https://example.test/owner/repo.git" }],
    ["omitted repo", {}],
  ] as const) {
    const fx = remoteFixture(t);
    const plan = join(fx.plans, "p.md");
    writeFileSync(plan, table("| live | pending | |\n"));
    writeReceipts(plan, {
      [key1]: {
        item: "i-old",
        step: "impl",
        state: "running",
        thread: "t1",
        ...extra,
      },
    });
    fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
    const { output, stderr } = run(fx, ["--sessions-file", fx.sessions]);
    assert.equal(output.complete, true, `${label}: ${stderr}`);
    assert.deepEqual(output.sources[0], { id: "plans", status: "ok" }, label);
    assert.ok(
      stderr.includes(`note: plans: ${plan}:1: orphan receipt ${key1}`),
      `${label}: ${stderr}`,
    );
    assert.ok(stderr.includes("missing item i-old"), `${label}: ${stderr}`);
    assert.ok(stderr.includes("thread t1"), `${label}: ${stderr}`);
    assert.ok(
      stderr.includes(`retire receipt ${key1} in ${plan}.dispatch.json`),
      `${label}: ${stderr}`,
    );
  }
});

void test("reused thread on another checkout or checkout none leaves old checkout unknown-orchestration-owner", async (t) => {
  const fx = remoteFixture(t);
  // The consumer refuses lock directories below /tmp on Linux.
  if (process.platform === "linux" && fx.root.startsWith("/tmp/")) {
    const state = mkdtempSync(join(homedir(), ".orch-ownership-"));
    t.after(() => rmSync(state, { recursive: true, force: true }));
    fx.env.XDG_STATE_HOME = state;
  }
  const oldCheckout = join(fx.root, "old-checkout");
  const otherCheckout = join(fx.root, "other-checkout");
  fx.git("worktree", "add", "-b", "old-work", oldCheckout);
  fx.git("worktree", "add", "-b", "other-work", otherCheckout);
  fx.git("update-ref", "refs/remotes/origin/main", "HEAD");
  fx.git("update-ref", "refs/remotes/origin/old-work", "HEAD");
  fx.git("update-ref", "refs/remotes/origin/other-work", "HEAD");

  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-old", step: "impl", state: "running", thread: "t1" },
  });
  fx.exportSessions([{ id: "t1", state: "completed", settled: true, checkout: "none" }]);
  const noneRes = run(fx, ["--sessions-file", fx.sessions]);
  assert.equal(noneRes.output.complete, true, noneRes.stderr);
  assert.equal(noneRes.output.unclaimed, "unknown");
  assert.deepEqual(noneRes.output.claims, []);

  fx.exportSessions([{ id: "t1", state: "completed", settled: true, path: otherCheckout }]);
  const otherRes = run(fx, ["--sessions-file", fx.sessions]);
  assert.equal(otherRes.output.complete, true, otherRes.stderr);
  assert.equal(otherRes.output.unclaimed, "unknown");
  assert.deepEqual(otherRes.output.claims, [
    { owner_ref: "t1", state: "clear", path: otherCheckout },
  ]);

  // Verify the final consumer verdict for oldCheckout is unknown-orchestration-owner.
  const ownershipFile = join(fx.root, "ownership.json");
  const snapshotFile = join(fx.root, "snapshot.json");
  const userFile = join(fx.root, "user.json");
  writeFileSync(snapshotFile, JSON.stringify(otherRes.output), { mode: 0o600 });
  writeFileSync(
    userFile,
    JSON.stringify({
      containers: "none",
      linuxProcessVisibility: "same-uid-visible",
      darwinProcessVisibility: "same-uid-visible",
    }),
    { mode: 0o600 },
  );
  writeFileSync(
    ownershipFile,
    JSON.stringify({
      repo: "example.test/owner/repo",
      requiredSources: ["plans", "ledger", "sessions"],
      maxAgeMs: 900000,
      file: snapshotFile,
    }),
    { mode: 0o600 },
  );
  writeFileSync(join(fx.root, "gh"), "#!/bin/sh\necho '[]'\n", { mode: 0o700 });
  const retireOut = execFileSync(
    fx.env.AO_SWARMREADY_BIN ?? "",
    [
      "worktree",
      "retire",
      "--repo-dir",
      fx.repo,
      "--github-repo",
      "owner/repo",
      "--default-branch",
      "main",
      "--ownership",
      ownershipFile,
      "--branch-publication",
      "remote-reachable",
      "--remote-reachability",
      "local-tracking",
      "--min-idle-hours",
      "0",
      "--user-config",
      userFile,
      ...(process.platform === "linux" ? ["--process-visibility", "same-uid-visible"] : []),
      "--json",
    ],
    {
      env: { ...fx.env, PATH: fx.root + ":" + (fx.env.PATH ?? "") },
      cwd: fx.root,
      encoding: "utf8",
    },
  );
  const { data } = JSON.parse(retireOut) as {
    data: { path: string; reason: string; verdict: string }[];
  };
  assert.equal(data.find((row) => row.path === oldCheckout)?.verdict, "keep", retireOut);
  const module = "../../../node_modules/@swarm-ax/swarmready-tools/dist/worktree/ownership.js";
  const gateModule =
    "../../../node_modules/@swarm-ax/swarmready-tools/dist/worktree/gates/orchestration-owner.js";
  const { ownershipPass } = (await import(module)) as {
    ownershipPass(
      this: void,
      options: { repo: string; ownership: string },
      length: number,
    ): Promise<{
      inspect(candidate: { entry: { branch: string }; target: string; admin: string }): {
        state: string;
        next: string;
      };
    }>;
  };
  const { gate } = (await import(gateModule)) as {
    gate: {
      check(context: {
        entry: { branch: string };
        target: string;
        admin: string;
        ownership: {
          inspect(candidate: { entry: { branch: string }; target: string; admin: string }): {
            state: string;
            next: string;
          };
        };
      }): { reason: string; next: string } | undefined;
    };
  };
  const pass = await ownershipPass({ repo: fx.repo, ownership: ownershipFile }, 40);
  const verdict = gate.check({
    entry: { branch: "old-work" },
    target: oldCheckout,
    admin: join(fx.repo, ".git", "worktrees", "old-checkout"),
    ownership: pass,
  });
  assert.equal(verdict?.reason, "unknown-orchestration-owner", JSON.stringify(verdict));
  const oldRow = data.find((row) => row.path === oldCheckout);
  if (oldRow?.reason !== "unknown-checkout-process") {
    assert.equal(oldRow?.reason, "unknown-orchestration-owner", JSON.stringify(data));
  }
});

void test("every unretired receipt for the same missing item is evaluated separately", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-old", step: "impl", state: "running", thread: "t1" },
    [key2]: { item: "i-old", step: "impl", state: "running", thread: "t1", branch: "" },
  });
  fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
  failClosed(fx, plan, key2, "i-old", ["--sessions-file", fx.sessions]);
});

for (const [label, extra] of [
  ["branch empty string", { branch: "" }],
  ["path empty string", { path: "" }],
  ["admin_dir null", { admin_dir: null }],
  ["pr empty object", { pr: {} }],
  ["repo empty string (closes repoMatcher bug)", { repo: "" }],
  ["repo whitespace", { repo: " " }],
  ["repo slash (closes repoMatcher normalization bypass)", { repo: "/" }],
  ["repo .git (closes repoMatcher normalization bypass)", { repo: ".git" }],
  ["repo .git.git (closes double-normalization bypass)", { repo: ".git.git" }],
  ["repo .git.git/ (closes double-normalization bypass)", { repo: ".git.git/" }],
  ["repo https://", { repo: "https://" }],
  ["repo https:///", { repo: "https:///" }],
  ["repo https:///.git", { repo: "https:///.git" }],
  ["repo https://.git (closes belongs empty bypass)", { repo: "https://.git" }],
  ["repo https://.git.git/", { repo: "https://.git.git/" }],
  ["repo owner/repo.git.git (double .git suffix)", { repo: "owner/repo.git.git" }],
  [
    "repo https://example.test/owner/repo.git.git (double .git suffix)",
    { repo: "https://example.test/owner/repo.git.git" },
  ],
  ["repo mismatch", { repo: "other/repo" }],
  ["thread leading whitespace", { thread: " t1" }],
  ["thread trailing whitespace", { thread: "t1 " }],
  ["thread flag prefix", { thread: "--all" }],
  ["thread missing", {}],
] as const) {
  void test(`orphan receipt guard fails closed for ${label}`, (t) => {
    const fx = remoteFixture(t);
    const plan = join(fx.plans, "p.md");
    writeFileSync(plan, table("| live | pending | |\n"));
    const base = { item: "i-old", step: "impl", state: "running" };
    const record =
      "thread" in extra || label === "thread missing"
        ? { ...base, ...extra }
        : { ...base, thread: "t1", ...extra };
    writeReceipts(plan, { [key1]: record });
    fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
    failClosed(fx, plan, key1, "i-old", ["--sessions-file", fx.sessions]);
  });
}

void test("orphan receipt guard (b) fails closed for empty item", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "", step: "impl", state: "running", thread: "t1" },
  });
  fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
  failClosed(fx, plan, key1, "<empty>", ["--sessions-file", fx.sessions]);
});

void test("orphan receipt guard (f) fails closed when thread is missing from --sessions-file or export is absent", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-old", step: "impl", state: "running", thread: "missing-t" },
  });
  fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
  const missingErr = failClosed(fx, plan, key1, "i-old", ["--sessions-file", fx.sessions]);
  assert.ok(missingErr.includes("thread missing-t is not in the sessions export"), missingErr);

  const absentErr = failClosed(fx, plan, key1, "i-old", []);
  assert.ok(absentErr.includes("no valid sessions export is available"), absentErr);
});

void test("orphan receipt guard (f) requests missing thread on pass 2 via live exporter", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-old", step: "impl", state: "running", thread: "t-late" },
  });
  const exporter = join(fx.root, "export.mjs");
  writeFileSync(
    exporter,
    `
const args = process.argv.slice(2);
const want = [];
for (let i = 0; i < args.length; i++) if (args[i] === "--thread-id") want.push(args[i + 1]);
const sessions = want.includes("t-late")
  ? [{ id: "t-late", state: "completed", settled: true }]
  : [];
process.stdout.write(JSON.stringify({
  repo: ${JSON.stringify("example.test/owner/repo")},
  complete: true,
  observed_at: new Date().toISOString(),
  sessions,
}));
`,
  );
  const ok = run(fx, [], JSON.stringify([process.execPath, exporter]));
  assert.equal(ok.output.complete, true, ok.stderr);
  assert.deepEqual(ok.output.sources[0], { id: "plans", status: "ok" });
  assert.ok(ok.stderr.includes(`requested thread t-late from sessions export`), ok.stderr);

  const missingExporter = join(fx.root, "export-missing.mjs");
  writeFileSync(
    missingExporter,
    `
process.stdout.write(JSON.stringify({
  repo: ${JSON.stringify("example.test/owner/repo")},
  complete: true,
  observed_at: new Date().toISOString(),
  sessions: [],
}));
`,
  );
  const bad = run(fx, [], JSON.stringify([process.execPath, missingExporter]));
  assert.equal(bad.output.complete, false, bad.stderr);
  assert.deepEqual(bad.output.sources[0], { id: "plans", status: "failed" });
  assert.ok(bad.stderr.includes(`receipt ${key1} in ${plan}.dispatch.json`), bad.stderr);
  assert.ok(bad.stderr.includes("missing item i-old"), bad.stderr);
  assert.ok(bad.stderr.includes("thread t-late is not in the sessions export"), bad.stderr);
  assert.ok(bad.stderr.includes(`action: restore item i-old to ${plan}`), bad.stderr);
});

void test("orphan receipt guard (f) preserves receipt identity when pass 2 drops a pass 1 thread", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-first", step: "impl", state: "running", thread: "t-pass1" },
    [key2]: { item: "i-second", step: "impl", state: "running", thread: "t-pass2" },
    ["launch-" + "c".repeat(32)]: {
      item: "i-absent",
      step: "impl",
      state: "running",
      thread: "t-absent",
    },
  });
  const exporter = join(fx.root, "export-drop.mjs");
  writeFileSync(
    exporter,
    `
const args = process.argv.slice(2);
const want = [];
for (let i = 0; i < args.length; i++) if (args[i] === "--thread-id") want.push(args[i + 1]);
const sessions = want.length === 0
  ? [{ id: "t-pass1", state: "completed", settled: true }]
  : [{ id: "t-pass2", state: "completed", settled: true }];
process.stdout.write(JSON.stringify({
  repo: ${JSON.stringify("example.test/owner/repo")},
  complete: true,
  observed_at: new Date().toISOString(),
  sessions,
}));
`,
  );
  const bad = run(fx, [], JSON.stringify([process.execPath, exporter]));
  assert.equal(bad.output.complete, false, bad.stderr);
  assert.deepEqual(bad.output.sources[0], { id: "plans", status: "failed" });
  assert.deepEqual(bad.output.sources.at(-1), { id: "sessions", status: "failed" });
  assert.ok(bad.stderr.includes(`orphan receipt ${key1}`), bad.stderr);
  assert.ok(bad.stderr.includes("missing item i-first"), bad.stderr);
  assert.ok(
    bad.stderr.includes("sessions changed during thread lookup; retry ownership"),
    bad.stderr,
  );
  // Verify the final error (not only the initial note) carries receipt identity, item, thread, and action.
  const errorLines = bad.stderr.split("\n").filter((line) => !line.includes("note: plans:"));
  const finalErr = errorLines.join("\n");
  assert.ok(finalErr.includes(`receipt ${key1} in ${plan}.dispatch.json`), finalErr);
  assert.ok(finalErr.includes("missing item i-first"), finalErr);
  assert.ok(finalErr.includes("thread t-pass1 is not in the sessions export"), finalErr);
  assert.ok(finalErr.includes(`action: restore item i-first to ${plan}`), finalErr);
  // t-pass2 appeared in the latest export; it must NOT be reported as missing.
  assert.ok(!finalErr.includes("thread t-pass2 is not in the sessions export"), finalErr);
  assert.ok(finalErr.includes("thread t-pass2 changed between sessions observations"), finalErr);
  // t-absent was missing from both passes; it must NOT be dropped on unstable retry.
  assert.ok(finalErr.includes("missing item i-absent"), finalErr);
  assert.ok(finalErr.includes("thread t-absent is not in the sessions export"), finalErr);
  // The sessions error block must not leak the literal "ownership: plans:" prefix.
  const sessionLines = errorLines.filter((line) => line.startsWith("ownership: sessions:"));
  assert.ok(sessionLines.length > 0, finalErr);
  for (const line of sessionLines) {
    assert.ok(!line.includes("ownership: plans:"), line);
  }
});

void test("orphan receipt guard (f) preserves receipt identity when expanded lookup is incomplete", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-inc", step: "impl", state: "running", thread: "t-inc" },
  });
  const exporter = join(fx.root, "export-incomplete.mjs");
  writeFileSync(
    exporter,
    `
const args = process.argv.slice(2);
const expanded = args.includes("--thread-id");
  const sessions = expanded
    ? [{ id: "t-inc", state: "completed", settled: true }]
    : [];
process.stdout.write(JSON.stringify({
  repo: ${JSON.stringify("example.test/owner/repo")},
  complete: !expanded,
  observed_at: new Date().toISOString(),
  sessions,
}));
`,
  );
  const bad = run(fx, [], JSON.stringify([process.execPath, exporter]));
  assert.equal(bad.output.complete, false, bad.stderr);
  assert.deepEqual(bad.output.sources[0], { id: "plans", status: "failed" });
  assert.deepEqual(bad.output.sources.at(-1), { id: "sessions", status: "failed" });
  const errorLines = bad.stderr.split("\n").filter((line) => !line.includes("note: plans:"));
  const planLines = errorLines.filter((line) => line.startsWith("ownership: plans:")).join("\n");
  const sessionLines = errorLines
    .filter((line) => line.startsWith("ownership: sessions:"))
    .join("\n");
  for (const block of [planLines, sessionLines]) {
    assert.ok(block.includes("incomplete sessions export"), block);
    assert.ok(block.includes(`receipt ${key1} in ${plan}.dispatch.json`), block);
    assert.ok(block.includes("missing item i-inc"), block);
    assert.ok(block.includes("thread t-inc"), block);
    assert.ok(block.includes("could not be verified because the sessions lookup failed"), block);
    assert.ok(!block.includes("is not in the sessions export"), block);
    assert.ok(block.includes(`action: restore item i-inc to ${plan}`), block);
  }
  assert.ok(!sessionLines.includes("ownership: plans:"), sessionLines);
});

void test("orphan receipt guard (f) does not claim incomplete when expanded export has wrong repo", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-repo", step: "impl", state: "running", thread: "t-repo" },
  });
  const exporter = join(fx.root, "export-wrong-repo.mjs");
  writeFileSync(
    exporter,
    `
const args = process.argv.slice(2);
const expanded = args.includes("--thread-id");
const repo = expanded ? "example.test/other/repo" : "example.test/owner/repo";
const sessions = expanded ? [{ id: "t-repo", state: "completed", settled: true }] : [];
process.stdout.write(JSON.stringify({
  repo,
  complete: true,
  observed_at: new Date().toISOString(),
  sessions,
}));
`,
  );
  const bad = run(fx, [], JSON.stringify([process.execPath, exporter]));
  assert.equal(bad.output.complete, false, bad.stderr);
  assert.deepEqual(bad.output.sources[0], { id: "plans", status: "failed" });
  assert.deepEqual(bad.output.sources.at(-1), { id: "sessions", status: "failed" });
  const errorLines = bad.stderr.split("\n").filter((line) => !line.includes("note: plans:"));
  const planLines = errorLines.filter((line) => line.startsWith("ownership: plans:")).join("\n");
  const sessionLines = errorLines
    .filter((line) => line.startsWith("ownership: sessions:"))
    .join("\n");
  for (const block of [planLines, sessionLines]) {
    assert.ok(block.includes("invalid sessions observation"), block);
    assert.ok(!block.includes("incomplete"), block);
    assert.ok(block.includes(`receipt ${key1} in ${plan}.dispatch.json`), block);
    assert.ok(block.includes("missing item i-repo"), block);
    assert.ok(block.includes("thread t-repo"), block);
    assert.ok(block.includes("could not be verified because the sessions lookup failed"), block);
    assert.ok(block.includes(`action: restore item i-repo to ${plan}`), block);
  }
  assert.ok(!sessionLines.includes("ownership: plans:"), sessionLines);
});

void test("plan Repo: header attribution preserves base parity for .git, double/triple .git, empty, and trailing slash", (t) => {
  for (const [label, header, expectComplete] of [
    [".git", "Repo: .git", false],
    ["double .git", "Repo: owner/repo.git.git", false],
    ["triple .git", "Repo: owner/repo.git.git.git", true],
    ["empty", "Repo: ", false],
    ["trailing slash", "Repo: owner/repo/", false],
  ] as const) {
    const fx = remoteFixture(t);
    writeFileSync(
      join(fx.plans, "header.md"),
      `${header}\n## Current state\n| ID | State | Threads |\n| --- | --- | --- |\n| a | in progress | t-missing |\n`,
    );
    fx.exportSessions([]);
    const res = run(fx, ["--sessions-file", fx.sessions]);
    assert.equal(res.output.complete, expectComplete, `${label}: ${res.stderr}`);
    assert.deepEqual(
      res.output.sources[0],
      { id: "plans", status: expectComplete ? "ok" : "failed" },
      label,
    );
  }
});

void test("huge repeated .git/ repo value fails closed in O(n) time", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: {
      item: "i-old",
      step: "impl",
      state: "running",
      thread: "t1",
      repo: "other" + ".git/".repeat(80_000),
    },
  });
  fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
  const result = spawnSync(
    orch,
    ["worktrees", "ownership", "--repo-dir", fx.repo, "--json", "--sessions-file", fx.sessions],
    // timeout-contract: regression guard for O(n^2) hang on 400 kB repeated .git/ repo value (F11).
    { env: fx.env, encoding: "utf8", timeout: 5_000 },
  );
  assert.equal(result.signal, null, `timed out or signaled: ${result.signal}`);
  assert.equal(result.status, 0, result.stderr);
  const output = JSON.parse(result.stdout) as Snapshot;
  assert.equal(output.complete, false, result.stderr);
  assert.deepEqual(output.sources[0], { id: "plans", status: "failed" });
  assert.ok(result.stderr.includes(`receipt ${key1} in ${plan}.dispatch.json`), result.stderr);
  assert.ok(result.stderr.includes("missing item i-old"), result.stderr);
  assert.ok(result.stderr.includes(`action: restore item i-old to ${plan}`), result.stderr);
});

void test("invalid receipt field types report receipt key, item, reason, and action", (t) => {
  for (const [label, extra, expected] of [
    ["repo null", { repo: null }, "field repo must be a string"],
    ["repo number", { repo: 123 }, "field repo must be a string"],
    ["thread null", { thread: null }, "field thread must be a string"],
  ] as const) {
    const fx = remoteFixture(t);
    const plan = join(fx.plans, "p.md");
    writeFileSync(plan, table("| live | pending | |\n"));
    writeReceipts(plan, {
      [key1]: { item: "i-bad", step: "impl", state: "running", ...extra },
    });
    const { output, stderr } = run(fx, []);
    assert.equal(output.complete, false, `${label}: ${stderr}`);
    assert.ok(stderr.includes(`receipt ${key1}`), `${label}: ${stderr}`);
    assert.ok(stderr.includes("item i-bad"), `${label}: ${stderr}`);
    assert.ok(stderr.includes(expected), `${label}: ${stderr}`);
    assert.ok(stderr.includes("action: fix the indicated field"), `${label}: ${stderr}`);
    assert.ok(!stderr.includes("or retire"), `${label}: ${stderr}`);
  }
});

void test("defective sibling row does not mask orphan receipt guard error", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("|  | pending | |\n| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: { item: "i-other-missing", step: "impl", state: "running", thread: "t1", branch: "" },
  });
  fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
  const stderr = failClosed(fx, plan, key1, "i-other-missing", ["--sessions-file", fx.sessions]);
  assert.ok(stderr.includes(`${plan}:4:`), stderr);
});

void test("mixed ordinary and orphan missing threads preserve both diagnostics", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(
    plan,
    "## Current state\n| ID | State | Threads |\n| --- | --- | --- |\n| live | in progress | t-ordinary |\n",
  );
  writeReceipts(plan, {
    [key1]: { item: "i-orphan", step: "impl", state: "running", thread: "t-orphan" },
  });
  const exporter = join(fx.root, "export-empty.mjs");
  writeFileSync(
    exporter,
    `
process.stdout.write(JSON.stringify({
  repo: ${JSON.stringify("example.test/owner/repo")},
  complete: true,
  observed_at: new Date().toISOString(),
  sessions: [],
}));
`,
  );
  const bad = run(fx, [], JSON.stringify([process.execPath, exporter]));
  assert.equal(bad.output.complete, false, bad.stderr);
  assert.deepEqual(bad.output.sources[0], { id: "plans", status: "failed" });
  const errorLines = bad.stderr
    .split("\n")
    .filter((line) => !line.includes("note: plans:"))
    .join("\n");
  assert.ok(
    errorLines.includes("fix missing plan threads in sessions export: t-ordinary"),
    errorLines,
  );
  assert.ok(errorLines.includes(`receipt ${key1} in ${plan}.dispatch.json`), errorLines);
  assert.ok(errorLines.includes("missing item i-orphan"), errorLines);
  assert.ok(errorLines.includes("thread t-orphan is not in the sessions export"), errorLines);
  assert.ok(errorLines.includes(`action: restore item i-orphan to ${plan}`), errorLines);
});

void test("orphan receipt guard (a) fails closed for unreadable or non-regular .dispatch.json", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));

  writeFileSync(plan + ".dispatch.json", "{not json");
  const badJson = run(fx, []);
  assert.equal(badJson.output.complete, false, badJson.stderr);
  assert.deepEqual(badJson.output.sources[0], { id: "plans", status: "failed" });

  const target = join(fx.root, "target.json");
  writeFileSync(target, "{}");
  const linkPlan = join(fx.plans, "link.md");
  writeFileSync(linkPlan, table("| live | pending | |\n"));
  symlinkSync(target, linkPlan + ".dispatch.json");
  const symRes = run(fx, []);
  assert.equal(symRes.output.complete, false, symRes.stderr);
  assert.ok(symRes.stderr.includes("unreadable plan receipts"), symRes.stderr);

  const dirPlan = join(fx.plans, "dir.md");
  writeFileSync(dirPlan, table("| live | pending | |\n"));
  mkdirSync(dirPlan + ".dispatch.json");
  const dirRes = run(fx, []);
  assert.equal(dirRes.output.complete, false, dirRes.stderr);
  assert.ok(dirRes.stderr.includes("unreadable plan receipts"), dirRes.stderr);
});

void test("orphan receipt guard (a) fails closed for isolated mode 000 sidecar", (t) => {
  const fx = remoteFixture(t);
  const modePlan = join(fx.plans, "mode000.md");
  const modeSidecar = modePlan + ".dispatch.json";
  writeFileSync(modePlan, table("| live | pending | |\n"));
  writeFileSync(modeSidecar, "{}");
  chmodSync(modeSidecar, 0o000);
  try {
    const modeRes = run(fx, []);
    assert.equal(modeRes.output.complete, false, modeRes.stderr);
    assert.deepEqual(modeRes.output.sources[0], { id: "plans", status: "failed" });
    assert.ok(modeRes.stderr.includes(modePlan), modeRes.stderr);
  } finally {
    chmodSync(modeSidecar, 0o600);
  }
});

void test("misleading Repo: suffix is omitted on error line when error already carries action:", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "mixed.md");
  writeFileSync(
    plan,
    `See ${foreign} and https://example.test/owner/repo/pull/1\n${table("| live | pending | |\n")}`,
  );
  writeReceipts(plan, {
    [key1]: { item: "i-old", step: "impl", state: "running" },
  });
  const { output, stderr } = run(fx, []);
  assert.equal(output.complete, false, stderr);
  const errorLine = stderr.split("\n").find((line) => line.includes(`receipt ${key1}`));
  assert.ok(errorLine !== undefined, stderr);
  assert.ok(errorLine.includes(`action: restore item i-old to ${plan}`), errorLine);
  assert.ok(!errorLine.includes("add a `Repo:` line"), errorLine);
});
