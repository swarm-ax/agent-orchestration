import assert from "node:assert/strict";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

import {
  cleanRow,
  makeRepoFixture,
  runPy,
} from "../commands/landing/node-compositor-fixture.test.ts";
import {
  makeBox,
  makeRepo,
  NOW,
  runPython,
} from "../commands/review/cra5a-fixtures.process.test.ts";
import { runNodePorted } from "./wire-node.ts";

async function native(argv: string[], cwd: string, env: Readonly<Record<string, string>>) {
  let stdout = "";
  let stderr = "";
  const exitCode = await runNodePorted(argv, {
    defaultEngine: "ts",
    allowPython: false,
    cwd,
    env: { ...env, AO_ALLOW_PYTHON: "0" },
    stdout: (text) => (stdout += text),
    stderr: (text) => (stderr += text),
    follow: new Map(),
    beforeRun: () => ({ status: "run", argv: [...argv], pythonPrefix: undefined }),
  });
  return { exitCode, stdout, stderr };
}

void test("a local PR cap counts both legacy and unverified local history like Python", async () => {
  const { cwd, base, head } = makeRepo();
  const { assets, tsLedger, env } = makeBox();
  const ref = "PR-7";
  const row = { ...cleanRow(ref, base, head, "prior"), repo: "widget" };
  const id = {
    version: 1,
    kind: "local",
    namespace: "widget",
    local_id: ref,
    external: "unverified",
  };
  const args = [
    "--ref",
    ref,
    "--cap",
    "--base",
    base,
    "--head",
    head,
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  for (const ref_identity of [undefined, id]) {
    const seed = JSON.stringify({ ...row, ref_identity }) + "\n";
    writeFileSync(tsLedger, seed);
    const py = runPython(cwd, args, env);
    assert.ok(py.stdout.includes("1/3"));
    writeFileSync(tsLedger, seed);
    const ts = await native(["review-round", ...args], cwd, env);
    assert.deepEqual(ts, { exitCode: py.rc, stdout: py.stdout, stderr: "" });
  }
});

void test("a project override hiding findings retries with the canonical project", async (t) => {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n");
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, env, base, head } = fx;
  const ledger = join(fx.dir, "ledger.jsonl");
  const ref = "EX-1";
  writeFileSync(assets, "preferences: {ledger: {repo_aliases: {old: demo, other: another}}}\n");
  const row = { ...cleanRow(ref, base, head, "prior"), result: "findings" };
  const seed = JSON.stringify(row) + "\n";
  const catalog = join(fx.dir, "custom catalog.yaml");
  const args = [
    "--repo",
    repo,
    "--ref",
    ref,
    "--repo-name",
    "other",
    "--risk",
    "low",
    "--assets",
    assets,
    "--ledger",
    ledger,
    "--catalog",
    catalog,
  ];
  for (const invocation of [args, args.slice(0, -2)]) {
    writeFileSync(ledger, seed);
    const py = runPy(invocation, repo, env);
    assert.ok(py.stdout.includes('--repo-name "$CANONICAL_PROJECT"'));
    writeFileSync(ledger, seed);
    assert.deepEqual(await native(["land-check", ...invocation], repo, env), py);
    assert.equal(readFileSync(ledger, "utf8"), seed);
  }
});

void test("a manual range requiring H4 defers without a false identity hold or a write", async (t) => {
  const fx = makeRepoFixture();
  t.after(() => rmSync(fx.dir, { recursive: true, force: true }));
  const { repo, assets, env, base, head } = fx;
  const ledger = join(fx.dir, "ledger.jsonl");
  const ref = "EX-8";
  const seed = JSON.stringify({ ...cleanRow(ref, base, head, "prior"), repo: "recorded" }) + "\n";
  const args = [
    "--repo",
    repo,
    "--ref",
    ref,
    "--risk",
    "low",
    "--base",
    base,
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
  writeFileSync(ledger, seed);
  const py = runPy(args, repo, env);
  assert.equal(py.exitCode, 0, py.stdout);
  writeFileSync(ledger, seed);
  const ts = await native(["land-check", ...args], repo, env);
  assert.equal(ts.exitCode, 1, ts.stdout);
  assert.equal(ts.stdout, "");
  assert.ok(ts.stderr.includes("unnamed landing range evidence"));
  assert.equal(readFileSync(ledger, "utf8"), seed);
});

void test("numbered rows from another project defer before writing instead of assuming a collision", async () => {
  const { cwd } = makeRepo();
  const { assets, tsLedger, env } = makeBox();
  const prior = {
    event: "review-round",
    ref: "PR-9",
    repo: "other",
    run_id: "old",
    result: "findings",
  };
  const seed = JSON.stringify(prior) + "\n";
  const args = [
    "--ref",
    "PR-9",
    "--repo",
    "widget",
    "--run-id",
    "next",
    "--result",
    "findings",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  writeFileSync(tsLedger, seed);
  const py = runPython(cwd, args, env);
  assert.equal(py.rc, 0, py.stdout);
  writeFileSync(tsLedger, seed);
  const ts = await native(["review-round", ...args], cwd, env);
  assert.equal(ts.exitCode, 1, ts.stdout);
  assert.equal(ts.stdout, "");
  assert.ok(ts.stderr.includes("unported review history"), ts.stderr);
  assert.equal(readFileSync(tsLedger, "utf8"), seed);
});

void test("recording the same numbered review again preserves the original evidence", async () => {
  const { cwd, base, head } = makeRepo();
  const { assets, tsLedger, env } = makeBox();
  const args = [
    "--ref",
    "PR-7",
    "--run-id",
    "same",
    "--result",
    "clean",
    "--base",
    base,
    "--head",
    head,
    "--evidence",
    "tests:passed",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  const first = runPython(cwd, args, env);
  assert.equal(first.rc, 0, first.stdout);
  const prior = readFileSync(tsLedger);
  const py = runPython(cwd, args, env);
  assert.equal(py.rc, 0, py.stdout);
  assert.deepEqual(readFileSync(tsLedger), prior);
  const ts = await native(["review-round", ...args], cwd, env);
  assert.deepEqual(ts, { exitCode: py.rc, stdout: py.stdout, stderr: "" });
  assert.deepEqual(readFileSync(tsLedger), prior);
});

void test("a non-checkout with local findings needs the checkout reader, not identity recovery", async () => {
  const { box, assets, tsLedger, env } = makeBox();
  const row = {
    event: "review-round",
    ref: "PR-7",
    repo: "widget",
    run_id: "prior",
    result: "findings",
  };
  const seed = JSON.stringify(row) + "\n";
  const args = [
    "--repo",
    "widget",
    "--ref",
    "PR-7",
    "--run-id",
    "next",
    "--result",
    "findings",
    "--assets",
    assets,
    "--ledger",
    tsLedger,
    "--now",
    NOW,
  ];
  writeFileSync(tsLedger, seed);
  const py = runPython(box, args, env);
  assert.equal(py.rc, 0, py.stdout);
  writeFileSync(tsLedger, seed);
  const ts = await native(["review-round", ...args], box, env);
  assert.equal(ts.exitCode, 1, ts.stdout);
  assert.equal(ts.stdout, "");
  assert.ok(ts.stderr.includes("unsupported review inputs"), ts.stderr);
  assert.equal(readFileSync(tsLedger, "utf8"), seed);
});
