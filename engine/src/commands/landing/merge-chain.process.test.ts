// Case table for #3429 part 5: merge-chain histories in native land-check.
//
// Route | Python | Base (d1fa892dd) | Head (part 5) | Must never happen
// ------|--------|------------------|---------------|------------------
// A1 single automatic base merge | 0, merge-review-chain + advisory + receipt | defer("merge chain") | 0, equals Python | checkout object writes
// A2 two-step automatic merge chain | 0, merge-review-chain (2 merges) + 2 advisories + receipt | defer("merge chain") | 0, equals Python | checkout object writes
// A3 automatic merge with scope receipt on old | 0, review receipt from old + merge-review-chain + receipt | defer("merge chain") | 0, equals Python | losing old scope check
// A4 automatic merge after clean delta chain | 0, merge-review-chain from delta head + receipt | defer("merge chain") | 0, equals Python | checkout object writes
// A5 automatic merge with finding on reviewed range | 3, review findings + full rebased action, no chain | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// A6 two-step chain with finding on intermediate merge | 3, review findings on m1, no chain | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// A7 automatic merge after clean delta missing prior finding | 3, delta re-review action, no chain | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// A8 exact clean full review after automatic merge | 0, review evidence: automatic merge, no chain | defer("merge chain") | 0, equals Python | merge-review-chain event
// A9 exact clean full review after conflicted merge supersedes finding | 0, no chain, receipt | defer("merge chain") | 0, equals Python | merge-review-chain event
// B1 lateral non-base merge | 3, cannot chain merge; second parent not reachable | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B2 stale merge base (declared base not merged) | 3, merge incorporated base ... on the branch at ... | defer("local review base") | 3, equals Python | merge-review-chain or receipt
// B3 stale merge base (declared base already ancestor) | 3, merge incorporated base ... review the full range | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B4 leading unreviewed commit before merge | 3, review the merge and fixes together | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B5 trailing unreviewed commit after merge | 3, review the merge and fixes together | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B6 second merge after unreviewed commit | 3, cannot chain merge after unreviewed commit | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B7 octopus merge (3 parents) | 3, cannot chain merge history; expected two-parent merge | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B8 conflicted intermediate merge before automatic merge | 3, review the full range | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B9 conflicted final merge without scope receipt | 3, review merge resolution + scope command | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B10 conflicted final merge with scope receipts on old and target | 3, review merge resolution + --implementer | defer("merge chain") | 3, equals Python | merge-review-chain or receipt
// B11 .gitattributes merge=union conflict (empty remerge-diff) | 3, merge-tree found conflicts | defer("merge chain") | 3, equals Python | false pass (exit 0)
// B12 custom external merge driver on overlapping file | 3 or 0 via driver | defer("merge chain") | defer("non-default merge attribute") | running driver, replay, lock, write
// B13 linear rebase onto base containing a merge commit | 0, equivalent patch, no chain | defer("merge chain") | 0, equals Python | merge-review-chain event
// B14 explicit fixes on conflicted merge with scope receipt | 3 | defer("merge chain") | defer("merge chain") before replay | replay, lock, write
// B15 M1/M3 ledger race: blocking review added before merge-chain append | 3, no merge-review-chain, no receipt | defer("merge chain") | 3, no chain, no receipt | stale approval or chain write
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { spawnUtf8Exec } from "../../core/entry.ts";
import { landCheckCmd } from "./entry-p9b.ts";
import { findings, ref, setup } from "./full-range-fixture.process.test.ts";
import { cleanRow } from "./node-compositor-fixture.test.ts";

type Row = Record<string, unknown>;
const policy = '- Review-options: {"max_rounds":20,"chain_automatic_merges":true}\n';

function normalizeEvents(raw: string): Row[] {
  return raw
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const { ts: _ts, idempotency_key: _key, ...rest } = JSON.parse(line) as Row;
      return rest;
    });
}

function assertFullParity(
  fx: ReturnType<typeof setup>,
  rows: Row[],
  code: number,
  base: string,
  pattern?: string,
) {
  const { actual, py, saved, expected, written, oracle } = fx.run(rows, base);
  assert.equal(py.exitCode, code, py.stdout + py.stderr);
  if (pattern !== undefined) assert.ok(py.stdout.includes(pattern), py.stdout);
  assert.deepEqual(actual, { status: "handled", ...py });
  assert.deepEqual(saved, expected);
  assert.deepEqual(normalizeEvents(written), normalizeEvents(oracle));
}

function mergeFixture(t: TestContext, extraPolicy = policy) {
  const fx = setup(t, extraPolicy);
  const { git, repo } = fx;
  const at = (sha: string) => git("checkout", "-q", "--detach", sha);
  const edit = (file: string, content: string, msg = "edit") => {
    writeFileSync(repo + "/" + file, content);
    git("add", file);
    git("commit", "-qm", msg);
    return git("rev-parse", "HEAD");
  };
  const merge = (other: string, msg = "merge") => {
    git("merge", "-q", "--no-ff", other, "-m", msg);
    return git("rev-parse", "HEAD");
  };
  const conflictMerge = (other: string, file: string, resolved: string) => {
    const res = spawnSync(
      "git",
      [
        "-c",
        "user.name=test",
        "-c",
        "user.email=test@example.org",
        "merge",
        "--no-ff",
        other,
      ],
      { cwd: repo, env: fx.env, encoding: "utf8" },
    );
    assert.equal(res.status, 1, res.stdout + res.stderr);
    writeFileSync(repo + "/" + file, resolved);
    git("add", file);
    git("commit", "-qm", "resolve conflict");
    return git("rev-parse", "HEAD");
  };
  const writeCatalog = () => {
    const path = repo + "/../catalog.yaml";
    writeFileSync(
      path,
      "models:\n  - { id: alpha, family: a, provider: pool-a, rating: 30 }\n  - { id: beta, family: b, provider: pool-b, rating: 52 }\n",
    );
    fx.args.push("--catalog", path);
  };
  return { ...fx, at, edit, merge, conflictMerge, writeCatalog };
}

void test("A1: single automatic base merge approves with merge-review-chain and advisory", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.head);
  const m1 = fx.merge(b1);
  assertFullParity(fx, [fx.first], 0, b1, `advisory: chained merge ${m1}`);
});

void test("A2: two-step automatic merge chain approves with both merges", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  const b2 = fx.commit("up2.txt");
  fx.at(fx.head);
  const m1 = fx.merge(b1, "merge b1");
  const m2 = fx.merge(b2, "merge b2");
  assertFullParity(fx, [fx.first], 0, b2, `advisory: chained merge ${m1}`);
  const { actual } = fx.native([fx.first], b2);
  assert.equal(actual.status, "handled");
  assert.ok(actual.stdout.includes(`advisory: chained merge ${m2}`), actual.stdout);
});

void test("A3: automatic merge with scope receipt on old reviewed range approves", (t) => {
  const fx = mergeFixture(t);
  fx.writeCatalog();
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.head);
  const m1 = fx.merge(b1);
  const rows: Row[] = [
    {
      event: "implementation",
      repo: "demo",
      ref,
      base: fx.base,
      head: fx.head,
      role: "implementer",
      model: "alpha",
      family: "a",
      effort: "high",
      provider: "pool-a",
    },
    {
      ...fx.first,
      role: "reviewer",
      model: "beta",
      family: "b",
      effort: "high",
      provider: "pool-b",
      implementer: "alpha",
      author_family: "a",
    },
  ];
  assertFullParity(fx, rows, 0, b1, `advisory: chained merge ${m1}`);
});

void test("A4: automatic merge after clean delta chain approves with merge-review-chain", (t) => {
  const fx = mergeFixture(t);
  const h1 = fx.commit("step1.txt");
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(h1);
  const m1 = fx.merge(b1);
  const rows: Row[] = [
    fx.first,
    { ...cleanRow(ref, fx.base, h1, "delta1"), delta_from: fx.head },
  ];
  assertFullParity(fx, rows, 0, b1, `advisory: chained merge ${m1}`);
});

void test("A5: automatic merge with open finding on reviewed range holds with full rebased action", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.head);
  fx.merge(b1);
  assertFullParity(fx, [{ ...fx.first, ...findings }], 3, b1, "review findings: one");
});

void test("A6: two-step merge chain with blocking finding on intermediate merge holds", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  const b2 = fx.commit("up2.txt");
  fx.at(fx.head);
  const m1 = fx.merge(b1, "merge b1");
  fx.merge(b2, "merge b2");
  const rows: Row[] = [fx.first, { ...cleanRow(ref, b1, m1, "mid-bad"), ...findings }];
  assertFullParity(fx, rows, 3, b2, "review findings: mid-bad");
});

void test("A7: automatic merge after clean delta missing prior finding holds with delta action", (t) => {
  const fx = mergeFixture(t);
  const h1 = fx.commit("step1.txt");
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(h1);
  fx.merge(b1);
  const rows: Row[] = [
    fx.first,
    { ...cleanRow(ref, fx.base, fx.head, "bad"), ...findings },
    { ...cleanRow(ref, fx.base, h1, "delta1"), delta_from: fx.head },
  ];
  assertFullParity(fx, rows, 3, b1, "re-review");
});

void test("A8: exact clean full review after automatic merge approves without merge-review-chain", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.head);
  const m1 = fx.merge(b1);
  assertFullParity(
    fx,
    [fx.first, cleanRow(ref, b1, m1, "exact")],
    0,
    b1,
    `review evidence: automatic merge ${fx.base}..${fx.head}`,
  );
});

void test("A9: exact clean full review after conflicted merge supersedes earlier finding", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.edit("README.md", "upstream\n", "up conflict");
  fx.at(fx.head);
  const h1 = fx.edit("README.md", "feature\n", "feat conflict");
  const m1 = fx.conflictMerge(b1, "README.md", "both\n");
  const rows: Row[] = [
    { ...cleanRow(ref, fx.base, h1, "old-bad"), ...findings },
    cleanRow(ref, b1, m1, "exact"),
  ];
  assertFullParity(fx, rows, 0, b1);
});

void test("B1: lateral non-base merge holds with cannot chain merge", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const side = fx.commit("side.txt");
  fx.at(fx.head);
  fx.merge(side, "lateral merge");
  assertFullParity(fx, [fx.first], 3, fx.base, "is not reachable from");
});

void test("B2: stale merge base (declared base not merged) holds with update command", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  const b2 = fx.commit("up2.txt");
  fx.at(fx.head);
  const m1 = fx.merge(b1, "merge b1");
  // Local range mode bypasses forge target-moved preflight and reaches _stale_merge_base_action.
  fx.args.splice(
    0,
    fx.args.length,
    "--ref",
    ref,
    "--repo-dir",
    fx.repo,
    "--base",
    b2,
    "--head",
    m1,
    "--risk",
    "low",
    "--ledger",
    fx.ledger,
    "--assets",
    fx.repo + "/../state/assets.yaml",
  );
  assertFullParity(fx, [fx.first], 3, b2, `incorporated base ${b1}, but the declared base is ${b2}`);
});

void test("B3: stale merge base (declared base already ancestor) holds with full review", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  const b2 = fx.commit("up2.txt");
  fx.at(fx.head);
  fx.merge(b2, "merge b2");
  // Force a second-parent merge of b1 after b2 is already merged, so last_base = b1 != b2 while b2 is ancestor of head.
  const tree = fx.git("rev-parse", "HEAD^{tree}");
  const m1 = fx.git("commit-tree", tree, "-p", fx.git("rev-parse", "HEAD"), "-p", b1, "-m", "m1");
  fx.at(m1);
  assertFullParity(fx, [fx.first], 3, b2, `review the full range ${b2}..${m1} with`);
});

void test("B4: leading unreviewed commit before merge holds with review together", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.head);
  fx.commit("leading.txt");
  fx.merge(b1, "merge b1");
  assertFullParity(fx, [fx.first], 3, b1, "review the merge and fixes together");
});

void test("B5: trailing unreviewed commit after merge holds with review together", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.head);
  fx.merge(b1, "merge b1");
  fx.commit("trailing.txt");
  assertFullParity(fx, [fx.first], 3, b1, "review the merge and fixes together");
});

void test("B6: second merge after unreviewed commit holds with cannot chain merge", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  const b2 = fx.commit("up2.txt");
  fx.at(fx.head);
  fx.merge(b1, "merge b1");
  fx.commit("between.txt");
  fx.merge(b2, "merge b2");
  assertFullParity(fx, [fx.first], 3, b2, "after unreviewed commit");
});

void test("B7: octopus merge holds with expected a two-parent merge", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.base);
  const b2 = fx.commit("up2.txt");
  fx.at(fx.head);
  const oct = fx.git("commit-tree", fx.head + "^{tree}", "-p", fx.head, "-p", b1, "-p", b2, "-m", "oct");
  fx.at(oct);
  assertFullParity(fx, [fx.first], 3, b1, "expected a two-parent merge");
});

void test("B8: conflicted intermediate merge before automatic merge holds with full review", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.edit("README.md", "upstream\n", "up1");
  const b2 = fx.commit("up2.txt");
  fx.at(fx.head);
  const h1 = fx.edit("README.md", "feature\n", "feat1");
  fx.conflictMerge(b1, "README.md", "both\n");
  const m2 = fx.merge(b2, "merge b2");
  assertFullParity(
    fx,
    [cleanRow(ref, fx.base, h1, "one")],
    3,
    b2,
    `review the full range ${b2}..${m2} with`,
  );
});

void test("B9: conflicted final merge without scope receipt holds with merge resolution and scope", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.edit("README.md", "upstream\n", "up1");
  fx.at(fx.head);
  const h1 = fx.edit("README.md", "feature\n", "feat1");
  fx.conflictMerge(b1, "README.md", "both\n");
  assertFullParity(
    fx,
    [cleanRow(ref, fx.base, h1, "one")],
    3,
    b1,
    "review the merge resolution with",
  );
});

void test("B10: conflicted final merge with scope receipts on old and target holds with --implementer", (t) => {
  const fx = mergeFixture(t);
  fx.writeCatalog();
  fx.at(fx.base);
  const b1 = fx.edit("README.md", "upstream\n", "up1");
  fx.at(fx.head);
  const h1 = fx.edit("README.md", "feature\n", "feat1");
  const m1 = fx.conflictMerge(b1, "README.md", "both\n");
  const scope = (base: string, head: string): Row => ({
    event: "implementation",
    repo: "demo",
    ref,
    base,
    head,
    role: "implementer",
    model: "alpha",
    family: "a",
    effort: "high",
    provider: "pool-a",
  });
  const rows: Row[] = [
    scope(fx.base, h1),
    scope(b1, m1),
    {
      ...cleanRow(ref, fx.base, h1, "one"),
      role: "reviewer",
      model: "beta",
      family: "b",
      effort: "high",
      provider: "pool-b",
      implementer: "alpha",
      author_family: "a",
    },
  ];
  assertFullParity(fx, rows, 3, b1, "--implementer alpha");
});

void test("B11: merge=union attribute hides conflict from remerge-diff but merge-tree holds (never false-passes)", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const seed = fx.edit(".gitattributes", "log.txt merge=union\n", "attr");
  const baseWithLog = fx.edit("log.txt", "line0\n", "seed log");
  const b1 = fx.edit("log.txt", "line0\nupstream\n", "up log");
  fx.at(baseWithLog);
  const h1 = fx.edit("log.txt", "line0\nfeature\n", "feat log");
  // Git merges cleanly using union driver -> remerge-diff is empty!
  fx.merge(b1, "union merge");
  assert.ok(seed.length === 40);
  assertFullParity(
    fx,
    [cleanRow(ref, baseWithLog, h1, "one")],
    3,
    b1,
    "merge-tree found conflicts",
  );
});

void test("B12: custom external merge driver on overlapping file defers before replay and never runs driver", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const seed = fx.edit("shared.lock", "a\n1\n2\n3\n4\nb\n", "seed");
  const b1 = fx.edit("shared.lock", "A\n1\n2\n3\n4\nb\n", "up");
  fx.at(seed);
  const h1 = fx.edit("shared.lock", "a\n1\n2\n3\n4\nB\n", "feat");
  fx.merge(b1, "merge");
  const marker = fx.ledger + ".driver";
  writeFileSync(fx.env["HOME"] + "/.gitconfig", `[merge "spy"]\n driver = touch "${marker}"\n`);
  writeFileSync(fx.repo + "/.git/info/attributes", "shared.lock merge=spy\n");
  const { actual } = fx.native([cleanRow(ref, seed, h1, "one")], b1);
  assert.deepEqual(actual, { status: "defer", reason: "non-default merge attribute" });
  assert.equal(existsSync(marker), false, "custom merge driver must not execute before defer");
});

void test("B13: linear rebase onto base containing a merge commit approves without merge-review-chain", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const side = fx.commit("side.txt");
  fx.at(fx.base);
  fx.commit("main1.txt");
  const b1 = fx.merge(side, "upstream merge");
  fx.git("cherry-pick", fx.head);
  const rebased = fx.git("rev-parse", "HEAD");
  assertFullParity(
    fx,
    [fx.first, cleanRow(ref, b1, rebased, "exact")],
    0,
    b1,
    `review evidence: equivalent patch ${fx.base}..${fx.head}`,
  );
});

void test("B14: explicit fixes on conflicted merge with scope receipt defer before replay", (t) => {
  const fx = mergeFixture(t);
  fx.writeCatalog();
  fx.at(fx.base);
  const b1 = fx.edit("README.md", "upstream\n", "up1");
  fx.at(fx.head);
  const h1 = fx.edit("README.md", "feature\n", "feat1");
  const m1 = fx.conflictMerge(b1, "README.md", "both\n");
  const rows: Row[] = [
    {
      event: "implementation",
      repo: "demo",
      ref,
      base: fx.base,
      head: h1,
      role: "implementer",
      model: "alpha",
      family: "a",
      effort: "high",
      provider: "pool-a",
    },
    { ...cleanRow(ref, fx.base, h1, "bad"), ...findings },
    {
      ...cleanRow(ref, fx.base, h1, "fix"),
      resolves: ["bad"],
      role: "reviewer",
      model: "beta",
      family: "b",
      effort: "high",
      provider: "pool-b",
      implementer: "alpha",
      author_family: "a",
    },
  ];
  assert.ok(m1.length === 40);
  const { actual } = fx.native(rows, b1);
  assert.equal(actual.status, "defer");
  assert.equal(fx.memo.state.replayed, false);
});

void test("B15: M1/M3 race — blocking review appended before merge-chain write holds without chain or receipt", (t) => {
  const fx = mergeFixture(t);
  fx.at(fx.base);
  const b1 = fx.commit("up1.txt");
  fx.at(fx.head);
  const m1 = fx.merge(b1, "merge b1");
  fx.git("update-ref", "refs/remotes/origin/main", b1);
  writeFileSync(
    fx.repo + "/../forge",
    JSON.stringify({
      repo: "github.com/org/demo",
      target: ref,
      base: b1,
      head: m1,
      base_ref: "main",
      draft: false,
      merge_queue: false,
    }),
  );
  const before = JSON.stringify(fx.first) + "\n";
  writeFileSync(fx.ledger, before);
  let injected = false;
  const actual = landCheckCmd(fx.args, {
    cwd: fx.repo,
    env: fx.env,
    exec(request) {
      const res = spawnUtf8Exec(request);
      // Inject a blocking review right after remerge-diff verifies m1, before merge-review-chain append.
      if (!injected && request.args.includes("--remerge-diff")) {
        injected = true;
        const late = { ...cleanRow(ref, b1, m1, "late-bad"), ...findings };
        writeFileSync(fx.ledger, before + JSON.stringify(late) + "\n");
      }
      return res;
    },
  });
  assert.equal(injected, true);
  assert.equal(actual.status, "handled");
  assert.equal(actual.exitCode, 3, actual.stdout);
  assert.ok(actual.stdout.includes("review findings: late-bad"), actual.stdout);
  assert.equal(existsSync(fx.repo + "/../receipt"), false);
  const written = readFileSync(fx.ledger, "utf8");
  assert.equal(written.includes("merge-review-chain"), false, written);
});
