// F10.1-F10.17 on real git: `isBaseInvariant`, `ensureCommitsLocal` and `policyBlobOidLocal`
// against Python's functions over seeded operations, each on its own copy of a checkout whose forge
// remote is a bare repository behind a fake ssh (base-git-harness.process.test.ts): the outcome,
// every git call when Python keeps no git cache, and the commits the checkout ends with.
import assert from "node:assert/strict";
import { cpSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { spawnExec } from "../../../core/git-node.ts";
import { Defer } from "../../review/report-text.ts";
import { parseForgeItem } from "../forge-item.ts";
import {
  fixture,
  gitOperations,
  oracle,
  OWN_OBJECTS,
  placedEnv,
  present,
} from "./base-git-harness.process.test.ts";
import type { Fixture, GitOp } from "./base-git-harness.process.test.ts";
import { ensureCommitsLocal, isBaseInvariant, policyBlobOidLocal } from "./entry.ts";
import type { LocalGitPorts, PyJson } from "./entry.ts";

type Placed = GitOp & { readonly repo: string };
type Outcome = { result: unknown; calls: unknown[][] };

const json = (value: unknown): unknown => JSON.parse(JSON.stringify(value ?? null)) as unknown;

function call(ports: LocalGitPorts, op: Placed, at: (offset: number | null) => number | null) {
  const item = op.target === null ? undefined : parseForgeItem(op.target);
  const { timeout, repo } = op;
  const deadline = at(op.deadline);
  if (op.kind === "invariant") {
    const c = op.check ?? {};
    const [ok, reason] = isBaseInvariant(
      ports,
      {
        repoDir: repo,
        oldTip: c["oldTip"] as PyJson,
        newTip: c["newTip"] as PyJson,
        head: c["head"] as PyJson,
        reviewedBase: c["reviewedBase"] as PyJson,
        expectedPolicyBlob: c["expected"] as PyJson,
        livePolicyBlob: c["live"] as PyJson,
        item,
        adapter: op.adapter,
      },
      { requireExpectedPolicyBlob: op.require === true, timeout, deadline },
    );
    return [ok, reason === "" ? null : reason];
  }
  if (op.kind === "ensure") {
    const options = { prHead: op.prHead ?? null, adapter: op.adapter, timeout, deadline };
    const shas = (op.shas ?? []) as PyJson[];
    return [...ensureCommitsLocal(ports, repo, item, shas, options)].sort();
  }
  return policyBlobOidLocal(ports, repo, op.commit as PyJson, deadline);
}

/** The port's `["ok", value]` and git calls, or "defer". */
function typescript(op: Placed, env: Record<string, string>): Outcome {
  const calls: unknown[][] = [];
  const exec: typeof spawnExec = (request) => {
    const where = request.cwd === op.repo ? "repo" : request.cwd;
    calls.push([where, ...request.args, request.env["GIT_NO_LAZY_FETCH"] ?? null]);
    return spawnExec(request);
  };
  const clock = () => performance.now() / 1000;
  const now = clock();
  const at = (offset: number | null) => (offset === null ? null : now + offset);
  const ports: LocalGitPorts = { exec, env, clock, gitDeadline: at(op.gitDeadline) };
  try {
    return { result: ["ok", json(call(ports, op, at))], calls };
  } catch (error) {
    if (error instanceof Defer) return { result: "defer", calls };
    throw error;
  }
}

/** Whether `inner` is `outer` with some calls left out: Python's cache saves repeated reads. */
function subsequence(inner: readonly unknown[], outer: readonly unknown[]): boolean {
  let at = 0;
  for (const entry of outer)
    if (at < inner.length && JSON.stringify(entry) === JSON.stringify(inner[at])) at++;
  return at === inner.length;
}

const REASONS = [
  "target policy changed on base branch",
  "target policy blob could not be verified",
  "receipt policy_blob_oid does not match original base tip",
  "target branch was force-pushed",
  "PR head is already contained in target branch",
  "merge-base changed on target branch",
  "moved target commit could not be fetched",
  null,
];

type Compared = {
  readonly op: GitOp;
  readonly got: Outcome;
  /** Python's `["ok", value]` or `["raise", ...]`, and its git calls. */
  readonly result: unknown;
  readonly calls: unknown[][];
  /** The commits the port's checkout ends with, and Python's. */
  readonly local: string[];
  readonly theirs: string[];
};

/** Runs `ops` through Python and the port, each on its own copy of its template. */
async function compare(fix: Fixture, ops: readonly GitOp[]): Promise<Compared[]> {
  const place = (side: string) =>
    ops.map((op, index): Placed => {
      const repo = join(fix.root, side, String(index));
      cpSync(fix.templates[op.template] ?? "", repo, { recursive: true });
      const env = placedEnv(op, repo);
      return { ...op, repo, ...(env === undefined ? {} : { env }) };
    });
  const sides = { py: place("py"), ts: place("ts") };
  const python = oracle(fix, sides.py);
  const ours = sides.ts.map((op) => typescript(op, { ...fix.env, ...op.env }));
  assert.equal(await python.done, "0: ");
  const lines = readFileSync(python.output, "utf8").split("\n");
  const theirs = lines
    .filter((line) => line !== "")
    .map((line) => JSON.parse(line) as [unknown, unknown[][]]);
  assert.equal(theirs.length, ops.length);
  return ops.map((op, index) => {
    const [result, calls = []] = theirs[index] ?? [];
    const ending = (placed: Placed[]) => present(fix, (placed[index] as Placed).repo);
    return {
      op,
      got: ours[index] as Outcome,
      result,
      calls,
      local: ending(sides.ts),
      theirs: ending(sides.py),
    };
  });
}

/** The outcome, the calls without Python's cache (a subsequence with it) and the commits agree. */
function agree({ op, got, result, calls, local, theirs }: Compared, where: string): void {
  if (got.result === "defer") assert.equal((result as unknown[])[0], "raise", where);
  else assert.deepEqual(got.result, result, where);
  if (!op.cache) assert.deepEqual(got.calls, calls, where);
  else assert.ok(subsequence(calls, got.calls), where);
  assert.deepEqual(local, theirs, where);
}

void test("the base checks decide, call git and fetch as Python's on real repositories", async () => {
  const root = mkdtempSync(join(tmpdir(), "b6f2a-"));
  try {
    const fix = fixture(root);
    const rows = await compare(fix, gitOperations(fix, 617_67, 300));
    const reached = new Map<unknown, number>();
    let [deferred, pulled, fetched, alternate, own] = [0, 0, 0, 0, 0];
    for (const [index, row] of rows.entries()) {
      const { op, got, local } = row;
      agree(row, `op ${index}: ${JSON.stringify(op)}`);
      if (got.result === "defer") deferred++;
      if (op.env?.["GIT_OBJECT_DIRECTORY"] !== undefined) {
        // Fetches into the operation's own object directory leave the checkout's objects as they were.
        if (got.calls.some((entry) => entry.includes("fetch"))) own++;
      } else if (op.env?.["GIT_ALTERNATE_OBJECT_DIRECTORIES"] !== undefined) alternate++;
      if (op.kind === "invariant") {
        const reason = ((got.result as unknown[])[1] as unknown[])[1];
        reached.set(reason, (reached.get(reason) ?? 0) + 1);
      }
      const asked = got.calls.some((entry) => entry.includes("refs/pull/12/head"));
      if (asked && local.includes("Hb") && !op.template.startsWith("most")) pulled++;
      // A template other than "most" has B0 and maybe B1; any other range commit came by its SHA.
      if (!op.template.startsWith("most") && local.some((name) => ["N2", "C", "F"].includes(name)))
        fetched++;
    }
    for (const reason of REASONS) assert.ok((reached.get(reason) ?? 0) > 0, String(reason));
    assert.ok(pulled > 0, "no PR head came through refs/pull/12/head");
    assert.ok(fetched > 0, "no missing commit came by its SHA");
    assert.ok(alternate >= 30, `alternate ${alternate}`);
    assert.ok(own >= 5, `own ${own}`);
    assert.equal(deferred, 0);
    console.log(
      `# ${rows.length} ops, ${deferred} deferred, ${fetched} fetched, ${pulled} pulled, ${alternate} with an alternate store, ${own} fetched into their own object directory, reasons ${JSON.stringify([...reached])}`,
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

void test("git finds and fetches objects where Python's environment points it", async () => {
  const root = mkdtempSync(join(tmpdir(), "b6f2a-"));
  try {
    const fix = fixture(root);
    const stores = {
      alternate: { GIT_ALTERNATE_OBJECT_DIRECTORIES: join(fix.root, "origin.git", "objects") },
      own: OWN_OBJECTS,
      inert: { GIT_MERGE_VERBOSITY: "5" },
      none: {},
    };
    const base = { template: "few-origin", cache: false, gitDeadline: null, deadline: null };
    const common = { ...base, timeout: null, target: "github.com/o/r#12", adapter: "github" };
    const ops = Object.values(stores).flatMap((env): GitOp[] => [
      { ...common, env, kind: "ensure", shas: [fix.shas.N2, fix.shas.B2], prHead: null },
      { ...common, env, kind: "blob", commit: fix.shas.B2 },
    ]);
    const rows = await compare(fix, ops);
    for (const [index, row] of rows.entries()) agree(row, `op ${index}: ${JSON.stringify(row.op)}`);
    const results = rows.map((row) => row.got.result);
    const fetched = ["ok", [fix.shas.N2, fix.shas.B2].sort()];
    // Each operation has its own copy of a checkout with B0 alone, so only the alternate store
    // lets the policy read see B2; with an object directory of its own, the fetch writes there.
    assert.deepEqual(results, [
      ["ok", []],
      ["ok", fix.digests.changed],
      fetched,
      ["ok", null],
      fetched,
      ["ok", null],
      fetched,
      ["ok", null],
    ]);
    assert.deepEqual(
      rows.map((row) => row.local.includes("N2")),
      [false, false, false, false, true, false, true, false],
    );
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
