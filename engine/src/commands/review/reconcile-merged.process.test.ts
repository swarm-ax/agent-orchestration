// reconcileMergedLineage (CRA P2-A.3) over real git and a real v4 store: a head that is an ancestor
// of the target closes its PR's lineage, and rewritten or unproven heads stay pending.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";

import { spawnTextExec, type Exec } from "../../core/entry.ts";
import * as ss from "../../state-store/entry.ts";
import { gitEnv, repository, temp } from "../landing/forge/merged-lineage-harness.process.test.ts";
import { lineageStart, reconcileMergedLineage } from "./entry.ts";
import type { Entry, ReconcileInput, RecordedTurn } from "./entry.ts";
import { gitIn, v4 } from "./round-e2e-harness.process.test.ts";

const REPO = "o/r";

/** A checkout on `main` with one base commit, a v4 store and a ledger of review rounds. */
function fixture(name: string) {
  const checkout = repository(name);
  const git = (...args: string[]) => gitIn(checkout.cwd, ...args);
  git("symbolic-ref", "HEAD", "refs/heads/main");
  const lines = (first: string, last = "z") => `${first}\nb\nc\nd\ne\nf\ng\n${last}\n`;
  checkout.write("src/a.ts", lines("a"));
  const base = checkout.commit("base");
  const stateDb = v4(`${name}.sqlite`);
  const entries: Entry[] = [];
  const branch = (label: string, from: string, path: string, text: string) => {
    git("checkout", "-q", "-B", label, from);
    checkout.write(path, text);
    const head = checkout.commit(label);
    git("checkout", "-q", "main");
    return head;
  };
  /** A recorded round; a clean one certifies `path` at its head. */
  const round = (
    ref: string,
    from: string | undefined,
    head: string,
    result = "clean",
    repo = REPO,
  ) => {
    const row = new Map<string, unknown>([
      ["event", "review-round"],
      ["repo", repo],
      ["ref", ref],
      ["run_id", `r${entries.length}`],
      ["result", result],
      ["base", from],
      ["head", head],
    ]);
    entries.push([entries.length, row] as unknown as Entry);
  };
  const certify = (ref: string, head: string, path = "src/a.ts") => {
    const store = ss.openStateStore(stateDb, { nowMs: 1 });
    ss.recordCertifiedBlob(store, {
      repo: REPO,
      prRef: ref,
      path,
      blobSha: git("rev-parse", `${head}:${path}`),
      depsFingerprint: "d".repeat(64),
      verifiedHeadSha: head,
      createdAtMs: Date.now(),
    });
    store.close();
  };
  const reviewed = (ref: string, from: string, head: string, path = "src/a.ts") => {
    round(ref, from, head);
    certify(ref, head, path);
  };
  return { ...checkout, git, lines, base, stateDb, entries, branch, round, certify, reviewed };
}
type Fixture = ReturnType<typeof fixture>;

const dryTurn = (ref: string, over: Partial<Extract<RecordedTurn, { kind: "recorded" }>> = {}) =>
  ({
    kind: "recorded",
    repeated: false,
    earlier: [],
    row: { event: "review-round", repo: REPO, ref },
    ...over,
  }) as unknown as RecordedTurn;

function inputFor(f: Fixture, over: Partial<ReconcileInput> = {}): ReconcileInput {
  return {
    dry: dryTurn("next"),
    tip: f.git("rev-parse", "main"),
    env: { ...gitEnv, AO_DAEMON_STATE_STORE: f.stateDb },
    repoDir: f.cwd,
    target: {},
    entries: () => f.entries,
    ...over,
  };
}
const reconcile = (f: Fixture, over: Partial<ReconcileInput> = {}) =>
  reconcileMergedLineage(inputFor(f, over));

function rows(stateDb: string, sql: string): string[] {
  const store = ss.openStateStore(stateDb, { nowMs: 1 });
  try {
    const found = store.db.prepare(sql).all();
    return found.map((row) => Object.values(row).map(String).join(" "));
  } finally {
    store.close();
  }
}
const closed = (f: Fixture) =>
  rows(f.stateDb, "SELECT pr_ref, closed_head_sha FROM pr_lineage ORDER BY pr_ref");
const marks = (f: Fixture, ref: string) =>
  rows(
    f.stateDb,
    `SELECT verified_head_sha FROM certified_blobs WHERE pr_ref='${ref}' ORDER BY path`,
  );
const sealed = (f: Fixture, ref: string, head: string) => {
  const [mark = ""] = marks(f, ref);
  return mark.startsWith(`${head}~`);
};
/** Runs `work` and returns what it wrote to stdout and stderr. */
function output(t: TestContext, work: () => void): string {
  const written: string[] = [];
  const keep = (text: unknown) => (written.push(String(text)), true);
  const mocks = [process.stdout, process.stderr].map((stream) =>
    t.mock.method(stream, "write", keep),
  );
  try {
    work();
  } finally {
    for (const mock of mocks) mock.mock.restore();
  }
  return written.join("");
}

void test("a two-parent merge closes the PR, later edits and all, and the next PR starts one deeper", (t) => {
  const f = fixture("merge");
  const head = f.branch("pr1", f.base, "src/a.ts", f.lines("one"));
  f.reviewed("1", f.base, head);
  f.git("merge", "-q", "--no-ff", "-m", "merge", "pr1");
  f.write("src/a.ts", f.lines("rewritten"));
  f.commit("same line again");
  const printed = output(t, () => reconcile(f));
  assert.equal(printed, "");
  assert.deepEqual(closed(f), [`1 ${head}`]);
  assert.ok(sealed(f, "1", head));
  const next = f.branch("pr2", "main", "src/a.ts", f.lines("two"));
  const row = { repo: REPO, ref: "2", base: f.git("rev-parse", "main"), head: next };
  const started = lineageStart(f.stateDb, {}, { cwd: f.cwd, env: gitEnv })(row);
  assert.ok(started.start?.status === "lineage");
  assert.equal(started.start.depth, 1);
});

void test("a fast-forward closes from the ledger's base, the PR's own and not a delta round's", () => {
  const f = fixture("ff");
  const first = f.branch("pr1", f.base, "src/a.ts", f.lines("one"));
  const second = f.branch("pr1", first, "src/b.ts", "b\n");
  f.reviewed("1", f.base, first);
  f.reviewed("1", first, second, "src/b.ts");
  f.git("merge", "-q", "--ff-only", "pr1");
  reconcile(f);
  assert.deepEqual(closed(f), [`1 ${second}`]);
  const [files = ""] = rows(f.stateDb, "SELECT prod_files_json FROM pr_lineage");
  assert.equal(files, '["src/a.ts","src/b.ts"]');
});

void test("external squash and rebase merges rewrite the head, so both PRs stay pending", () => {
  const f = fixture("rewritten");
  const squash = f.branch("pr1", f.base, "src/a.ts", f.lines("one"));
  const rebased = f.branch("pr2", f.base, "src/b.ts", "b\n");
  f.reviewed("1", f.base, squash);
  f.reviewed("2", f.base, rebased, "src/b.ts");
  f.write("src/c.ts", "unrelated\n");
  f.commit("other work");
  f.git("merge", "-q", "--squash", "pr1");
  f.commit("squash pr1");
  f.git("cherry-pick", rebased);
  reconcile(f);
  assert.deepEqual(closed(f), []);
  assert.deepEqual(marks(f, "1"), [`${squash}?`]);
  assert.deepEqual(marks(f, "2"), [`${rebased}?`]);
});

void test("an independent commit with the same change does not close the open PR", () => {
  const f = fixture("sibling");
  const open = f.branch("pr", f.base, "src/a.ts", f.lines("same"));
  f.reviewed("1", f.base, open);
  f.write("src/a.ts", f.lines("same"));
  f.commit("the same change, another commit");
  assert.equal(f.git("rev-parse", "main^{tree}"), f.git("rev-parse", `${open}^{tree}`));
  reconcile(f);
  assert.deepEqual(closed(f), []);
  assert.deepEqual(marks(f, "1"), [`${open}?`]);
});

void test("nothing unproven closes: open, stacked, empty, no tip", () => {
  const f = fixture("negative");
  const open = f.branch("open", f.base, "src/a.ts", f.lines("open"));
  f.reviewed("open", f.base, open);
  // A stacked child's base is its open parent's head.
  const child = f.branch("child", open, "src/child.ts", "c\n");
  f.reviewed("child", open, child, "src/child.ts");
  const empty = f.git("commit-tree", `${f.base}^{tree}`, "-p", f.base, "-m", "empty");
  f.reviewed("empty", f.base, empty);
  f.git("merge", "-q", "--no-ff", "-m", "empty", empty);
  reconcile(f);
  assert.deepEqual(closed(f), []);

  const merged = f.branch("pr", f.base, "src/b.ts", "b\n");
  f.reviewed("pr", f.base, merged, "src/b.ts");
  f.git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  reconcile(f, { tip: undefined });
  reconcile(f, { tip: "origin/main" });
  assert.deepEqual(closed(f), []);
  assert.deepEqual(marks(f, "pr"), [`${merged}?`]);
});

void test("the newest reviewed head decides: findings at H2 keep the PR open until H2 lands", () => {
  const f = fixture("h2");
  const first = f.branch("pr", f.base, "src/a.ts", f.lines("one"));
  const second = f.branch("pr", first, "src/a.ts", f.lines("two"));
  f.reviewed("1", f.base, first);
  f.round("1", first, second, "findings");
  // An amend of the first run keeps its position: H2 still decides.
  const amended = f.entries[0];
  assert.ok(amended);
  f.entries.push([f.entries.length, amended[1]]);
  f.git("merge", "-q", "--no-ff", "-m", "H1", first);
  reconcile(f);
  assert.deepEqual(closed(f), []);
  f.git("merge", "-q", "--no-ff", "-m", "H2", second);
  reconcile(f);
  assert.deepEqual(closed(f), [`1 ${second}`]);
  assert.deepEqual(marks(f, "1"), [`${first}!`]);
});

void test("an H2 findings round recorded under a repository alias keeps the PR open at H1", () => {
  const f = fixture("alias");
  const first = f.branch("pr", f.base, "src/a.ts", f.lines("one"));
  const second = f.branch("pr", first, "src/a.ts", f.lines("two"));
  f.reviewed("1", f.base, first);
  f.round("1", first, second, "findings", "o/old-r");
  f.git("merge", "-q", "--no-ff", "-m", "H1", first);
  const aliases = () => new Map([["old-r", "r"]]);
  reconcile(f, { aliases });
  assert.deepEqual(closed(f), []);
  f.git("merge", "-q", "--no-ff", "-m", "H2", second);
  reconcile(f, { aliases });
  assert.deepEqual(closed(f), [`1 ${second}`]);
});

void test("another owner's same-named alias round cannot close this owner's open PR", () => {
  const f = fixture("owners");
  const open = f.branch("pr", f.base, "src/a.ts", f.lines("one"));
  f.reviewed("1", f.base, open);
  const landed = f.branch("foreign", f.base, "src/b.ts", "b\n");
  f.round("1", f.base, landed, "clean", "other/old-r");
  f.git("merge", "-q", "--no-ff", "-m", "foreign", "foreign");
  reconcile(f, { aliases: () => new Map([["old-r", "r"]]) });
  assert.deepEqual(closed(f), []);
  assert.deepEqual(marks(f, "1"), [`${open}?`]);
});

void test("a round under an ownerless alias is ambiguous, so the PR stays pending", () => {
  const f = fixture("ownerless");
  const first = f.branch("pr", f.base, "src/a.ts", f.lines("one"));
  const second = f.branch("pr", first, "src/a.ts", f.lines("two"));
  f.reviewed("1", f.base, first);
  f.round("1", first, second, "findings", "old-r");
  f.git("merge", "-q", "--no-ff", "-m", "H1", first);
  reconcile(f, { aliases: () => new Map([["old-r", "r"]]) });
  assert.deepEqual(closed(f), []);
});

void test("an existing empty store with no sidecars gets none from a no-pending read", () => {
  const f = fixture("sidecars");
  const sidecars = () => ["-wal", "-shm"].filter((suffix) => existsSync(f.stateDb + suffix));
  assert.deepEqual(sidecars(), []);
  reconcile(f);
  assert.deepEqual(sidecars(), []);
});

void test("a PR already closed at another head keeps its lineage id", () => {
  const f = fixture("closed");
  const redesigned = f.branch("old", f.base, "src/a.ts", f.lines("old"));
  const head = f.branch("pr", f.base, "src/a.ts", f.lines("new"));
  const store = ss.openStateStore(f.stateDb, { nowMs: 1 });
  const closing = { repo: REPO, prRef: "1", prodFiles: ["src/a.ts"], prodLoc: 2, linkedIssues: [] };
  ss.recordInferredLineage(store, { ...closing, closedHeadSha: redesigned, nowMs: Date.now() });
  store.close();
  const before = rows(f.stateDb, "SELECT * FROM pr_lineage");
  f.reviewed("1", f.base, head);
  f.git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  reconcile(f);
  assert.deepEqual(rows(f.stateDb, "SELECT * FROM pr_lineage"), before);
});

void test("another host's store, no ledger: the base comes from a two-parent merge, else nothing closes", () => {
  const f = fixture("multihost");
  const merged = f.branch("pr1", f.base, "src/a.ts", f.lines("one"));
  f.certify("1", merged);
  f.git("merge", "-q", "--no-ff", "-m", "merge", "pr1");
  const forwarded = f.branch("pr2", "main", "src/b.ts", "b\n");
  f.certify("2", forwarded, "src/b.ts");
  f.git("merge", "-q", "--ff-only", "pr2");
  // The merge of another branch sits right above the fast-forwarded head.
  f.branch("side", "main", "src/d.ts", "d\n");
  f.git("merge", "-q", "--no-ff", "-m", "side", "side");
  const squashed = f.branch("pr3", "main", "src/c.ts", "c\n");
  f.certify("3", squashed, "src/c.ts");
  f.git("merge", "-q", "--squash", "pr3");
  f.commit("squash");
  reconcile(f);
  assert.deepEqual(closed(f), [`1 ${merged}`]);
});

/** Another process reconciling the same merge, as one more lane's first round. */
const lane = (f: Fixture, script: string): Promise<string> =>
  new Promise((done) => {
    const input = { ...inputFor(f), entries: f.entries.map(([pos, row]) => [pos, [...row]]) };
    const child = spawn(process.execPath, [script, JSON.stringify(input)], { env: gitEnv });
    let text = "";
    child.stdout.on("data", (chunk) => (text += String(chunk)));
    child.stderr.on("data", (chunk) => (text += String(chunk)));
    child.on("close", (code) => done(`${code} ${text}`));
  });

void test("four first rounds at once after a merge record one row and one lineage id", async () => {
  const f = fixture("race");
  const head = f.branch("pr", f.base, "src/a.ts", f.lines("one"));
  f.reviewed("1", f.base, head);
  f.git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  const script = join(temp, "lane.mjs");
  const module = new URL("./reconcile-merged.ts", import.meta.url).href;
  writeFileSync(
    script,
    `import { reconcileMergedLineage } from ${JSON.stringify(module)};
const input = JSON.parse(process.argv[2]);
const entries = input.entries.map(([pos, row]) => [pos, new Map(row)]);
reconcileMergedLineage({ ...input, entries: () => entries });
`,
  );
  chmodSync(script, 0o600);
  const done = await Promise.all([1, 2, 3, 4].map(() => lane(f, script)));
  assert.deepEqual(done, ["0 ", "0 ", "0 ", "0 "]);
  assert.deepEqual(closed(f), [`1 ${head}`]);
  assert.ok(sealed(f, "1", head));
});

void test("no-op paths run no git and write nothing", () => {
  const f = fixture("noop");
  const spawned: string[] = [];
  const exec: Exec = (request) => (spawned.push(request.file), spawnTextExec(request));
  const missing = join(temp, "noop-missing.sqlite");
  const env = { ...gitEnv, AO_DAEMON_STATE_STORE: f.stateDb };
  reconcile(f, { exec }); // No pending rows.
  const head = f.branch("pr", f.base, "src/a.ts", f.lines("one"));
  f.reviewed("1", f.base, head);
  f.git("merge", "-q", "--no-ff", "-m", "merge", "pr");
  const before = rows(f.stateDb, "SELECT * FROM certified_blobs");
  const cases: Partial<ReconcileInput>[] = [
    { env: { ...env, AO_NO_DAEMON: "1" } },
    { env: { ...env, AO_ENGINE: "python" } },
    { env: { ...env, AO_LINEAGE: "0" } },
    { env: { ...env, AO_DAEMON_STATE_STORE: missing } },
    { dry: undefined }, // The dry pass failed or deferred.
    { dry: { kind: "invalid", message: "held" } },
    { dry: dryTurn("next", { earlier: [{}] }) }, // r2 and later.
    { dry: dryTurn("next", { repeated: true }) },
    { dry: dryTurn("next", { row: { event: "self-review", repo: REPO, ref: "next" } }) },
    { dry: dryTurn("1") }, // The round's own PR is never a candidate.
  ];
  for (const over of cases) reconcile(f, { exec, ...over });
  assert.deepEqual(spawned, []);
  assert.equal(existsSync(missing), false);
  assert.deepEqual(rows(f.stateDb, "SELECT * FROM certified_blobs"), before);
  assert.deepEqual(closed(f), []);
  reconcile(f, { exec });
  assert.ok(spawned.length > 0);
  assert.deepEqual(closed(f), [`1 ${head}`]);
});
