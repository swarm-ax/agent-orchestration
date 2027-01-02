import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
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

void test("orphan receipt without own locators delegates to complete sessions export with note", (t) => {
  const fx = remoteFixture(t);
  const plan = join(fx.plans, "p.md");
  writeFileSync(plan, table("| live | pending | |\n"));
  writeReceipts(plan, {
    [key1]: {
      item: "i-old",
      step: "impl",
      state: "running",
      thread: "t1",
      repo: "owner/repo",
    },
  });
  fx.exportSessions([{ id: "t1", state: "completed", settled: true }]);
  const { output, stderr } = run(fx, ["--sessions-file", fx.sessions]);
  assert.equal(output.complete, true, stderr);
  assert.deepEqual(output.sources[0], { id: "plans", status: "ok" });
  assert.ok(stderr.includes(`note: plans: ${plan}:1: orphan receipt ${key1}`), stderr);
  assert.ok(stderr.includes("missing item i-old"), stderr);
  assert.ok(stderr.includes("thread t1"), stderr);
  assert.ok(stderr.includes(`retire receipt ${key1} in ${plan}.dispatch.json`), stderr);
});

void test("reused thread on another checkout or checkout none leaves old checkout unclaimed", (t) => {
  const fx = remoteFixture(t);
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

  const otherCheckout = join(fx.root, "other-checkout");
  mkdirSync(otherCheckout);
  fx.exportSessions([{ id: "t1", state: "completed", settled: true, path: otherCheckout }]);
  const otherRes = run(fx, ["--sessions-file", fx.sessions]);
  assert.equal(otherRes.output.complete, true, otherRes.stderr);
  assert.equal(otherRes.output.unclaimed, "unknown");
  assert.deepEqual(otherRes.output.claims, [
    { owner_ref: "t1", state: "clear", path: otherCheckout },
  ]);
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
  assert.ok(bad.stderr.includes("fix missing plan threads in sessions export: t-late"), bad.stderr);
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

  chmodSync(target, 0o600);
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
