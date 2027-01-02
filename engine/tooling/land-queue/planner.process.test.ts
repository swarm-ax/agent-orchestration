import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { planBisect } from "./bisect.ts";
import { sharedSteps } from "./coordinator.ts";
import { planBatch } from "./planner.ts";
import { DEFAULT_CONFIG, type PullSnapshot, type QueueConfig } from "./types.ts";

function fixture(t: TestContext) {
  const repo = mkdtempSync(join(tmpdir(), "land-queue-"));
  t.after(() => rmSync(repo, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: repo,
      encoding: "utf8",
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "t",
        GIT_AUTHOR_EMAIL: "t@example.test",
        GIT_COMMITTER_NAME: "t",
        GIT_COMMITTER_EMAIL: "t@example.test",
      },
    }).trim();
  const commit = (file: string, content: string) => {
    writeFileSync(join(repo, file), content);
    git("add", file);
    git("-c", "commit.gpgsign=false", "commit", "-qm", file);
    return git("rev-parse", "HEAD");
  };
  git("init", "-q", "-b", "main");
  const root = commit("shared.txt", "base\n");
  const pull = (
    number: number,
    file = `f${number}.txt`,
    base = "main",
    from = base === "main" ? root : base,
  ): PullSnapshot => {
    git("checkout", "-qb", `branch-${number}`, from);
    const headSha = commit(file, `change ${number}\n`);
    git("checkout", "-q", "main");
    return {
      number,
      title: `PR ${number}`,
      body: `<!-- ao-land-head: ${headSha} -->`,
      state: "OPEN",
      isDraft: false,
      isFork: false,
      labels: ["land"],
      headSha,
      headRef: `branch-${number}`,
      baseRef: base,
      unresolvedThreadCount: 0,
      requeueCount: 0,
      queuedAt: number,
    };
  };
  const plan = (pulls: PullSnapshot[], baseSha = root, config?: QueueConfig) =>
    planBatch({ repo, baseSha, pulls, ...(config ? { config } : {}) });
  const isAncestor = (sha: string, of: string) =>
    git("merge-base", "--all", sha, of).split("\n").includes(sha);
  const files = (sha: string) => git("ls-tree", "--name-only", sha).split("\n");
  return { repo, git, commit, root, pull, plan, isAncestor, files };
}

void test("builds a two-parent merge for one pull without touching the checkout", (t) => {
  const { git, root, pull, plan, isAncestor } = fixture(t);
  const one = pull(1);
  const result = plan([one]);
  assert.equal(git("log", "-1", "--format=%P", result.tipSha), `${root} ${one.headSha}`);
  assert.equal(git("log", "-1", "--format=%s", result.tipSha), "PR 1 (#1)");
  assert.ok(isAncestor(one.headSha, result.tipSha));
  assert.equal(plan([one]).tipSha, result.tipSha);
  assert.equal(git("rev-parse", "HEAD"), root);
  assert.equal(git("status", "--porcelain"), "");
});

void test("chains a burst and bisects on the prebuilt middle commit", (t) => {
  const { git, root, pull, plan, isAncestor } = fixture(t);
  const pulls = [pull(1), pull(2), pull(3)];
  const { entries, tipSha } = plan(pulls);
  assert.equal(entries.length, 3);
  assert.equal(plan(pulls).mergeTipSha, entries.at(-1)?.commitSha);
  for (const item of pulls) assert.ok(isAncestor(item.headSha, tipSha));
  assert.equal(git("rev-list", "--first-parent", "--count", `${root}..${tipSha}`), "3");
  const step = planBisect(entries, 0);
  assert.ok(step.kind === "probe" && step.probeCommitSha === entries[0]?.commitSha);
});

void test("merges a two-layer stack base first", (t) => {
  const { pull, plan, isAncestor, files } = fixture(t);
  const a = pull(1);
  const b = pull(2, "f2.txt", "branch-1");
  const result = plan([b, a]);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [1, 2],
  );
  assert.ok(isAncestor(a.headSha, result.tipSha) && isAncestor(b.headSha, result.tipSha));
  assert.deepEqual(files(result.tipSha), ["f1.txt", "f2.txt", "shared.txt"]);
});

void test("ejects a main conflict with its stack and keeps unrelated pulls", (t) => {
  const { commit, pull, plan } = fixture(t);
  const a = pull(1, "shared.txt");
  const b = pull(2, "f2.txt", "branch-1");
  const c = pull(3);
  const result = plan([a, b, c], commit("shared.txt", "main moved\n"));
  assert.deepEqual(result.conflicts, [
    { number: 1, action: "eject", reason: "conflicts-with-base", files: ["shared.txt"] },
    { number: 2, action: "eject", reason: "ancestor-eject:#1", files: [] },
  ]);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [3],
  );
});

void test("defers a batch-only conflict along with its stacked child", (t) => {
  const { pull, plan } = fixture(t);
  const result = plan([
    pull(1, "shared.txt"),
    pull(2, "shared.txt"),
    pull(3, "f3.txt", "branch-2"),
  ]);
  assert.deepEqual(result.conflicts, [
    { number: 2, action: "defer", reason: "conflicts-with-batch", files: ["shared.txt"] },
    { number: 3, action: "defer", reason: "ancestor-defer:#2", files: [] },
  ]);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [1],
  );
  assert.deepEqual(result.ejected, []);
});

void test("ejects a child that conflicts with its moved parent and defers one that does not", (t) => {
  const { git, commit, pull, plan } = fixture(t);
  const a = pull(1);
  const b = pull(2, "shared.txt", "branch-1");
  git("checkout", "-q", "branch-1");
  const headSha = commit("shared.txt", "parent moved\n");
  git("checkout", "-q", "main");
  const moved = { ...a, headSha, body: `<!-- ao-land-head: ${headSha} -->` };
  assert.equal(plan([moved, b]).conflicts[0]?.action, "eject");
  const other = pull(3, "shared.txt");
  assert.equal(plan([{ ...other, queuedAt: 0 }, a, b]).conflicts[0]?.action, "defer");
});

void test("ejects unmergeable heads with their stacks and plans the rest", (t) => {
  const { git, commit, pull, plan } = fixture(t);
  const [normal, orphan, child, missing] = [
    pull(1),
    pull(2),
    pull(3, "f3.txt", "branch-2"),
    pull(4),
  ];
  git("checkout", "-q", "--orphan", "orphan");
  const headSha = commit("orphan.txt", "no shared history\n");
  git("checkout", "-q", "main");
  const head = (item: PullSnapshot, sha: string) => ({
    ...item,
    headSha: sha,
    body: `<!-- ao-land-head: ${sha} -->`,
  });
  const result = plan([normal, head(orphan, headSha), child, head(missing, "f".repeat(40))]);
  assert.deepEqual(result.ejected, [
    { number: 2, reason: "unrelated-histories" },
    { number: 4, reason: "unmergeable-head" },
    { number: 3, reason: "ancestor-ejected:#2" },
  ]);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [1],
  );
  assert.deepEqual([result.conflicts, result.overCap], [[], []]);
});

void test("lists admitted pulls left out by the batch cap", (t) => {
  const { pull, plan } = fixture(t);
  const urgent = { ...pull(10), labels: ["land-urgent"] };
  const normals = Array.from({ length: 8 }, (_, index) => pull(index + 1));
  const result = plan([...normals, urgent]);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [10],
  );
  assert.deepEqual(result.overCap, []);
  assert.deepEqual(result.deferredByUrgent, [1, 2, 3, 4, 5, 6, 7, 8]);
  const explained = sharedSteps.explain(result, new Set([1, 2, 3, 4, 5, 6, 7, 8, 10]));
  assert.ok(explained.includes("- #1 waiting for urgent batch"), explained.join("\n"));
  assert.ok(
    !explained.some((line) => line.includes("is over the batch cap")),
    explained.join("\n"),
  );
});

void test("backfills slots freed by a base conflict up to the batch cap", (t) => {
  const { commit, pull, plan } = fixture(t);
  const config = { ...DEFAULT_CONFIG, maxBatch: 3 };
  const pulls = [pull(1), pull(2, "shared.txt"), pull(3), pull(4), pull(5)];
  const result = plan(pulls, commit("shared.txt", "main moved\n"), config);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [1, 3, 4],
  );
  assert.deepEqual(result.conflicts, [
    { number: 2, action: "eject", reason: "conflicts-with-base", files: ["shared.txt"] },
  ]);
  assert.deepEqual(result.overCap, [5]);
});

void test("backfills slots freed by a batch conflict and its cascaded child", (t) => {
  const { root, pull, plan } = fixture(t);
  const config = { ...DEFAULT_CONFIG, maxBatch: 3 };
  const pulls = [
    pull(1, "shared.txt"),
    pull(2, "shared.txt"),
    pull(3, "f3.txt", "branch-2"),
    pull(4),
    pull(5),
    pull(6),
  ];
  const result = plan(pulls, root, config);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [1, 4, 5],
  );
  assert.deepEqual(result.conflicts, [
    { number: 2, action: "defer", reason: "conflicts-with-batch", files: ["shared.txt"] },
    { number: 3, action: "defer", reason: "ancestor-defer:#2", files: [] },
  ]);
  assert.deepEqual(result.overCap, [6]);
});

void test("backfills slots freed by a carried pull and its cascaded child", (t) => {
  const { root, pull, plan } = fixture(t);
  const config = { ...DEFAULT_CONFIG, maxBatch: 3 };
  const inner = { ...pull(2), queuedAt: 2 };
  const outer = { ...pull(1, "f1.txt", "main", inner.headSha), queuedAt: 1 };
  const child = pull(3, "f3.txt", "branch-2");
  const result = plan([outer, inner, child, pull(4), pull(5), pull(6)], root, config);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [1, 4, 5],
  );
  assert.deepEqual(result.conflicts, [
    { number: 2, action: "carried", reason: "carried-by-batch:#1", files: [] },
    { number: 3, action: "defer", reason: "ancestor-carried:#2", files: [] },
  ]);
  assert.deepEqual(result.overCap, [6]);
});

void test("leaves an oversized stack whole in overCap and fills the last slot with a later single", (t) => {
  const { root, pull, plan } = fixture(t);
  const config = { ...DEFAULT_CONFIG, maxBatch: 3 };
  const pulls = [pull(1), pull(2), pull(3), pull(4, "f4.txt", "branch-3"), pull(5), pull(6)];
  const result = plan(pulls, root, config);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [1, 2, 5],
  );
  assert.deepEqual(result.conflicts, []);
  assert.deepEqual(result.overCap, [3, 4, 6]);
});

void test("cascades a root conflict in a stack taller than the cap and backfills from the next unit", (t) => {
  const { commit, pull, plan } = fixture(t);
  const config = { ...DEFAULT_CONFIG, maxBatch: 3 };
  const pulls = [
    pull(1, "shared.txt"),
    pull(2, "f2.txt", "branch-1"),
    pull(3, "f3.txt", "branch-2"),
    pull(4, "f4.txt", "branch-3"),
    pull(5),
    pull(6),
    pull(7),
    pull(8),
  ];
  const result = plan(pulls, commit("shared.txt", "main moved\n"), config);
  assert.deepEqual(
    result.entries.map((entry) => entry.number),
    [5, 6, 7],
  );
  assert.deepEqual(result.conflicts, [
    { number: 1, action: "eject", reason: "conflicts-with-base", files: ["shared.txt"] },
    { number: 2, action: "eject", reason: "ancestor-eject:#1", files: [] },
    { number: 3, action: "eject", reason: "ancestor-eject:#1", files: [] },
    { number: 4, action: "eject", reason: "ancestor-eject:#1", files: [] },
  ]);
  assert.deepEqual(result.overCap, [8]);
});

void test("ejects heads already in the base and marks ones the batch carries", (t) => {
  const { git, root, pull, plan } = fixture(t);
  const one = pull(1);
  const at = (number: number, sha: string, base = "main"): PullSnapshot => ({
    ...one,
    number,
    headSha: sha,
    headRef: `branch-${number}`,
    baseRef: base,
    body: `<!-- ao-land-head: ${sha} -->`,
    queuedAt: number,
  });
  const empty = plan([at(2, root), pull(3, "f3.txt", "branch-2", root)]);
  assert.deepEqual(empty.ejected, [
    { number: 2, reason: "already-merged-or-empty" },
    { number: 3, reason: "ancestor-ejected:#2" },
  ]);
  assert.equal(empty.tipSha, root);
  const twice = plan([one, at(4, one.headSha), at(5, one.headSha, "branch-4")]);
  assert.deepEqual(twice.conflicts, [
    { number: 4, action: "carried", reason: "carried-by-batch:#1", files: [] },
    { number: 5, action: "defer", reason: "ancestor-carried:#4", files: [] },
  ]);
  for (const { commitSha } of twice.entries)
    assert.equal(git("log", "-1", "--format=%P", commitSha).split(" ").length, 2);
});

void test("carries a pull inside an earlier one and replans it if the batch fails", (t) => {
  const { git, root, pull, plan, isAncestor } = fixture(t);
  const inner = { ...pull(2), queuedAt: 2 };
  const outer = { ...pull(1, "f1.txt", "main", inner.headSha), queuedAt: 1 };
  const child = pull(3, "f3.txt", "branch-2");
  const parents = (sha: string) => git("log", "-1", "--format=%P", sha);

  const first = plan([outer, inner, child]);
  assert.deepEqual(first.ejected, []);
  assert.deepEqual(first.conflicts, [
    { number: 2, action: "carried", reason: "carried-by-batch:#1", files: [] },
    { number: 3, action: "defer", reason: "ancestor-carried:#2", files: [] },
  ]);
  assert.deepEqual(
    first.entries.map((entry) => entry.number),
    [1],
  );
  assert.equal(parents(first.tipSha), `${root} ${outer.headSha}`);

  const failed = plan([inner, child]);
  assert.deepEqual([failed.conflicts, failed.ejected], [[], []]);
  const [two, three] = failed.entries;
  assert.equal(parents(two?.commitSha ?? ""), `${root} ${inner.headSha}`);
  assert.equal(parents(three?.commitSha ?? ""), `${two?.commitSha} ${child.headSha}`);

  assert.ok(isAncestor(inner.headSha, first.tipSha));
  const landed = plan([inner], first.tipSha);
  assert.deepEqual(landed.ejected, [{ number: 2, reason: "already-merged-or-empty" }]);
  assert.deepEqual([landed.entries, landed.tipSha], [[], first.tipSha]);
  const body = `<!-- ao-land-head: ${root} -->`;
  assert.deepEqual(plan([{ ...inner, headSha: root, body }]).ejected, [
    { number: 2, reason: "already-merged-or-empty" },
  ]);
});

void test("keeps a child of an unready parent waiting without checking its head", (t) => {
  const { pull, plan } = fixture(t);
  const parent = pull(10);
  const headSha = "e".repeat(40);
  const body = `<!-- ao-land-head: ${headSha} -->`;
  const child = { ...pull(11, "f11.txt", "branch-10"), headSha, body };
  for (const [labels, reason] of [
    [["land", "hold"], "hold-label"],
    [[], "missing-land-label"],
  ] as const) {
    const result = plan([{ ...parent, labels }, child]);
    assert.deepEqual(result.waiting, [{ number: 11, reason: "waiting-for-base:#10" }]);
    assert.deepEqual(result.ejected, [{ number: 10, reason }]);
  }
});

void test("excludes cascade-ejected descendants of a conflicting urgent pull from deferredByUrgent", (t) => {
  const { repo, commit, pull, plan } = fixture(t);
  const moved = commit("shared.txt", "main moved\n");
  const five = { ...pull(5, "shared.txt"), labels: ["land-urgent"] };
  const six = pull(6, "f6.txt", "branch-5");
  const eight = pull(8, "f8.txt", "branch-6");
  const seven = { ...pull(7), labels: ["land-urgent"] };
  const nine = pull(9);

  // (a) Another urgent PR (#7) still exists: #6/#8 are ejected (skipped), not deferredByUrgent; #9 is deferredByUrgent.
  const withOtherUrgent = plan([five, six, eight, seven, nine], moved);
  assert.deepEqual(
    withOtherUrgent.entries.map((entry) => entry.number),
    [7],
  );
  assert.deepEqual(withOtherUrgent.conflicts, [
    { number: 5, action: "eject", reason: "conflicts-with-base", files: ["shared.txt"] },
    { number: 6, action: "eject", reason: "ancestor-eject:#5", files: [] },
    { number: 8, action: "eject", reason: "ancestor-eject:#5", files: [] },
  ]);
  assert.deepEqual(withOtherUrgent.deferredByUrgent, [9]);
  assert.deepEqual(withOtherUrgent.overCap, []);
  const explainedA = sharedSteps.explain(withOtherUrgent, new Set([5, 6, 7, 8, 9]));
  assert.ok(explainedA.includes("- #9 waiting for urgent batch"), explainedA.join("\n"));
  assert.ok(!explainedA.includes("- #6 waiting for urgent batch"), explainedA.join("\n"));
  assert.ok(!explainedA.includes("- #8 waiting for urgent batch"), explainedA.join("\n"));

  // (b) #5 is the only urgent PR and conflicts: #6/#8 are skipped (not deferredByUrgent), and planUnjudged batches #9.
  const singleResult = plan([five, six, eight, nine], moved);
  assert.deepEqual(singleResult.conflicts, [
    { number: 5, action: "eject", reason: "conflicts-with-base", files: ["shared.txt"] },
    { number: 6, action: "eject", reason: "ancestor-eject:#5", files: [] },
    { number: 8, action: "eject", reason: "ancestor-eject:#5", files: [] },
  ]);
  assert.deepEqual(singleResult.deferredByUrgent, [9]);
  assert.deepEqual(singleResult.overCap, []);
  const explainedB = sharedSteps.explain(singleResult, new Set([5, 6, 8, 9]));
  assert.ok(explainedB.includes("- #9 waiting for urgent batch"), explainedB.join("\n"));
  assert.ok(!explainedB.includes("- #6 waiting for urgent batch"), explainedB.join("\n"));
  assert.ok(!explainedB.includes("- #8 waiting for urgent batch"), explainedB.join("\n"));

  const replanned = sharedSteps.planUnjudged(repo, moved, [five, six, eight, nine], []);
  assert.deepEqual(
    replanned.entries.map((entry) => entry.number),
    [9],
  );
  assert.deepEqual(replanned.conflicts, [
    { number: 5, action: "eject", reason: "conflicts-with-base", files: ["shared.txt"] },
    { number: 6, action: "eject", reason: "ancestor-eject:#5", files: [] },
    { number: 8, action: "eject", reason: "ancestor-eject:#5", files: [] },
  ]);
  assert.deepEqual(replanned.deferredByUrgent, []);
  assert.deepEqual(replanned.overCap, []);
});

void test("fails the plan instead of ejecting pulls when a git object is damaged", (t) => {
  const { repo, git, pull, plan } = fixture(t);
  const pulls = [pull(1), pull(2)];
  const head = pulls[0]?.headSha ?? "";
  for (const sha of [head, git("rev-parse", `${head}^{tree}`)]) {
    const path = join(repo, ".git", "objects", sha.slice(0, 2), sha.slice(2));
    const original = readFileSync(path);
    chmodSync(path, 0o600);
    writeFileSync(path, "garbage");
    assert.throws(() => plan(pulls), /git [a-z-]+ failed/u);
    writeFileSync(path, original);
  }
  assert.equal(plan(pulls).entries.length, 2);
});
