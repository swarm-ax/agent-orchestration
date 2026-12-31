// A fixed local project can use its own implementation and selection rows.
// Keep both in the snapshot for author exclusion, scope receipts and policy.
// Conflicts, links, foreign identities and unsupported history still defer
// before any adapter, lock or write. Standalone and forge routes are unchanged.
import assert from "node:assert/strict";
import fs, { readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec } from "../../core/entry.ts";
import { beforeEffects } from "../../slice-router/wrote.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { cleanRow, makeRepoFixture, runPy } from "./node-compositor-fixture.test.ts";

const ref = "item-7";
const own = { repo: "demo", ref };
const identity = { version: 1, kind: "local", namespace: "demo", local_id: ref };
const pick = { ...own, event: "select", role: "implementer", run_id: "writer" };
type Row = Record<string, unknown>;

function setup(t: TestContext) {
  const fx = makeRepoFixture("## Orchestration\n- Repo-name: demo\n- Land: squash merge\n");
  const { dir, repo, assets, env, base, head } = fx;
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ledger = join(dir, "state/ledger.jsonl");
  const args = [
    "--ref",
    ref,
    "--repo",
    repo,
    "--risk",
    "low",
    "--base",
    base,
    "--head",
    head,
    "--assets",
    assets,
    "--ledger",
    ledger,
  ];
  const review = cleanRow(ref, base, head, "review");
  const receipt = { ...own, event: "implementation", role: "implementer", base, head };
  const seed = (rows: Row[]) =>
    writeFileSync(ledger, rows.map((row) => JSON.stringify(row) + "\n").join(""));
  const objects = () =>
    readdirSync(join(repo, ".git/objects"), { recursive: true, encoding: "utf8" }).sort();
  return { repo, env, dir, ledger, args, review, receipt, seed, objects };
}

void test("exact local claims retain Python's author exclusions, holds and plan advice", (t) => {
  const { repo, env, args, review, receipt, seed, objects, ledger } = setup(t);
  const rows: Row[][] = [
    [pick, receipt, review],
    [{ ...pick, ref_identity: identity }, review],
    [{ ...pick, worker_run: "review" }, review],
    [
      { ...receipt, ref_identity: identity },
      { ...review, result: "findings" },
    ],
    [receipt, { ...receipt, model: "another" }, { ...review, family: "fixture" }],
    [pick],
  ];
  for (const [index, history] of rows.entries()) {
    const argv = index % 2 === 0 ? args : [...args, "--plan"];
    seed(history);
    const expected = runPy(argv, repo, env);
    assert.ok([0, 3].includes(expected.exitCode), JSON.stringify(expected));
    seed(history);
    const before = objects();
    const bytes = readFileSync(ledger);
    const result = landCheckCmd(argv, { cwd: repo, env });
    assert.deepEqual(result, { status: "handled", ...expected }, String(index));
    assert.deepEqual(objects(), before);
    if (argv.includes("--plan")) assert.deepEqual(readFileSync(ledger), bytes);
  }
});

void test("unsupported local claims keep the handoff silent and free of effects", (t) => {
  const { repo, env, args, review, receipt, seed, objects, ledger, dir } = setup(t);
  const cases: Row[] = [
    { ...pick, event: "scope" },
    { ...pick, blocking: true },
    { ...pick, repo: "other" },
    { ...pick, ref_identity: { ...identity, namespace: "other" } },
    { ...receipt, head: receipt["base"] },
    { ...receipt, disputed_authorship: true },
    { ...receipt, moved_from: "elsewhere" },
    { ...receipt, linked_issues: ["issue-1"] },
    { ...pick, parent_digest: "unknown" },
    { ...pick, pinned: true },
    { ...receipt, obligation: "pending" },
    { ...receipt, dirty: true },
    { ...review, dirty: true },
  ];
  for (const row of cases) {
    seed([pick, review, row]);
    const bytes = readFileSync(ledger);
    const before = objects();
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).sort();
    const result = beforeEffects(() =>
      landCheckCmd(args, {
        cwd: repo,
        env,
        exec: (q) => {
          assert.equal(q.file, "git");
          return spawnUtf8Exec(q);
        },
      }),
    );
    assert.equal(result?.status, "defer", JSON.stringify(row));
    assert.deepEqual(objects(), before);
    assert.deepEqual(readFileSync(ledger), bytes);
    assert.deepEqual(readdirSync(dir, { recursive: true, encoding: "utf8" }).sort(), files);
  }
});

void test("a selection appended at the reviews lock excludes the newly identified author", (t) => {
  const { repo, env, args, review, receipt, seed, ledger } = setup(t);
  const late = { ...pick, worker_run: "review" };
  seed([receipt, review, late]);
  const expected = runPy(args, repo, env);
  assert.equal(expected.exitCode, 3, expected.stdout);
  seed([receipt, review]);
  const open = fs.openSync;
  let appended = false;
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  t.mock.method(fs, "openSync", (...params: Parameters<typeof open>) => {
    if (!appended && params[0] === ledger + ".reviews.lock.sqlite") {
      appended = true;
      fs.appendFileSync(ledger, JSON.stringify(late) + "\n");
    }
    return open(...params);
  });
  syncBuiltinESMExports();
  const answer = landCheckCmd(args, { cwd: repo, env });
  assert.ok(appended);
  assert.deepEqual(answer, { status: "handled", ...expected });
});
