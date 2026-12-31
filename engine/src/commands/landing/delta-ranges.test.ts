// Autonomous unit tests for `delta-ranges.ts` (`preserves` rejects invalid/missing/symbolic SHAs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { RangeFacts } from "./delta-ranges-match.ts";
import { bounded } from "./delta-ranges-walk.ts";
import { landing, preserves } from "./delta-ranges.ts";
import { LandingError } from "./stop.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

void test("preserves rejects invalid, missing, and symbolic identical SHAs and accepts real commits", () => {
  const dir = mkdtempSync(`${tmpdir()}/delta-ranges-`);
  try {
    const run = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
    run("init", "-q", "-b", "main");
    writeFileSync(`${dir}/index.txt`, "base\n");
    run("add", "index.txt");
    run("commit", "-qm", "base");
    const base = run("rev-parse", "HEAD");
    writeFileSync(`${dir}/index.txt`, "head\n");
    run("commit", "-qam", "head");
    const head = run("rev-parse", "HEAD");

    const git = checkoutGit({ cwd: dir, env: GIT_ENV });
    assert.equal(preserves(git, { base, head: "broken!" }, { base, head: "broken!" }), false);
    assert.equal(
      preserves(git, { base, head: "1".repeat(40) }, { base, head: "1".repeat(40) }),
      false,
    );
    assert.equal(preserves(git, { base, head: "HEAD" }, { base, head: "HEAD" }), false);
    assert.equal(preserves(git, { base, head }, { base, head }), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

void test("delta predecessor walk terminates on a 60-round chain containing a cycle", () => {
  const base = "0".repeat(40);
  const heads = Array.from({ length: 60 }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
  const rows: Record<string, unknown>[] = heads.map((head, n) => ({
    base,
    head,
    dirty: false,
    result: "clean",
    run_id: `round-${n}`,
    ...(n > 0 ? { delta_from: heads[n - 1] } : {}),
  }));
  rows.splice(2, 0, { ...rows[0], run_id: "cycle", delta_from: heads[1] });
  const late: Record<string, unknown> = {
    ...rows[0],
    run_id: "late",
    result: "findings",
    finding_classes: { security: 1 },
  };
  const allRows = [...rows, late];
  const lastRow = rows[rows.length - 1] as Record<string, unknown>;
  const asked = new Map<string, number>();
  const git = (args: readonly string[]) => {
    asked.set(args.join(" "), (asked.get(args.join(" ")) ?? 0) + 1);
    const out = (text: string, code = 0) => ({
      code,
      text,
      stdout: text,
      stderr: "",
      stdoutBytes: Buffer.from(text),
    });
    if (args[0] === "rev-list" && args.includes("--first-parent")) {
      const [from, to] = (args.at(-1) ?? "").split("..");
      return out(`${to} ${from}\n`);
    }
    if (args[0] === "diff" && args.includes("--quiet")) return out("", 1);
    if (args[0] === "rev-list" && args.includes("--ancestry-path")) {
      const [, to] = (args.at(-1) ?? "").split("..");
      return out(`${to}\n`);
    }
    return out("");
  };
  const rc = {
    a: {},
    git,
    pre: { repoDir: "/repo" },
    pol: {
      lp: {
        repo: "example",
        ref: "github.com/org/example#42",
        required: false,
        options: { max_rounds: 2, after_cap_blocking: ["security"], stop_on_regression: true },
      },
    },
  } as unknown as Parameters<typeof landing>[0];
  // Bound the set lookups, not the time: a walk that rescans the history per round and span is cubic.
  const has = Reflect.get(Set.prototype, "has") as (this: Set<unknown>, value: unknown) => boolean;
  const limit = 10 * rows.length ** 2;
  let lookups = 0;
  Set.prototype.has = function (this: Set<unknown>, value: unknown) {
    if (++lookups > limit) throw new Error("more than " + String(limit) + " set lookups");
    return has.call(this, value);
  };
  try {
    assert.throws(
      () =>
        landing(
          rc,
          allRows,
          [[rows.length, lastRow]],
          { base, head: heads[heads.length - 1] as string },
          [],
          false,
        ),
      (err: unknown) => err instanceof LandingError && err.message.includes("--resolves late"),
    );
  } finally {
    Set.prototype.has = has;
  }
  // Each span is read once, and the advice reads the last one again.
  const spans = [...asked].filter(([args]) => args.startsWith("rev-list --ancestry-path"));
  assert.ok(spans.length >= rows.length - 2);
  assert.ok(spans.filter(([, times]) => times > 1).length <= 1);
});

/** `size` first reviews, findings, overlapping deltas and consecutive deltas on one line of commits. */
function overlapping(size: number) {
  const base = "0".repeat(40);
  const sha = (n: number) => (n + 1).toString(16).padStart(40, "0");
  const review = (n: number, from?: number): Record<string, unknown> => ({
    base,
    head: sha(n),
    dirty: false,
    result: "clean",
    ...(from === undefined ? {} : { delta_from: sha(from) }),
  });
  const each = (row: (n: number) => Record<string, unknown>) =>
    Array.from({ length: size }, (_, n) => row(n));
  const late = { result: "findings", finding_classes: { security: 1 } };
  const rows = [
    ...each((n) => review(n)),
    ...each((n) => ({ ...review(size + n), ...late })),
    ...each((n) => review(2 * size, n)),
    ...each((n) => review(2 * size + n + 1, 2 * size + n)),
  ].map((row, n) => ({ ...row, run_id: "run" + String(n) }));
  const calls = { git: 0 };
  const git = (args: readonly string[]) => {
    calls.git++;
    const [from = "", to = ""] = (args.at(-1) ?? "").split("..");
    const first = parseInt(from, 16);
    const line = Array.from({ length: Math.max(0, parseInt(to, 16) - first) }, (_, n) =>
      sha(first + n),
    );
    const text =
      args[0] === "rev-list" &&
      !args.some((arg) => arg.includes("merges") || arg.includes("parents="))
        ? line.reverse().join("\n")
        : "";
    const code = args[0] === "diff" && args.includes("--quiet") ? 1 : 0;
    return { code, text, stdout: text, stderr: "", stdoutBytes: Buffer.from(text) };
  };
  const options = { max_rounds: 6, chain_automatic_merges: false };
  const lp = { repo: "example", ref: "github.com/org/example#42", required: false, options };
  const rc = { a: {}, git, entries: [], pre: { repoDir: "/repo" }, pol: { lp } };
  return {
    rows,
    calls,
    target: { base, head: sha(3 * size) },
    rc: rc as unknown as Parameters<typeof landing>[0],
  };
}
/** What `landing` ends with, and the set operations that it spends. */
function spend({ rows, rc, target }: ReturnType<typeof overlapping>, limit: number) {
  const { has, add } = Object.fromEntries(
    ["has", "add"].map((name) => [name, Reflect.get(Set.prototype, name) as unknown]),
  ) as Record<"has" | "add", (this: Set<unknown>, value: unknown) => never>;
  let count = 0;
  const step = () => {
    if (++count > limit) throw new Error("more than " + String(limit) + " set operations");
  };
  Set.prototype.has = function (this: Set<unknown>, value: unknown) {
    step();
    return has.call(this, value);
  };
  Set.prototype.add = function (this: Set<unknown>, value: unknown) {
    step();
    return add.call(this, value);
  };
  try {
    landing(rc, rows, [[rows.length, rows.at(-1) ?? {}]], target, [], true);
    return { count, end: "answer" };
  } catch (err) {
    return { count, end: err instanceof LandingError ? "answer" : String(err) };
  } finally {
    Object.assign(Set.prototype, { has, add });
  }
}
void test("a delta history past the size bound defers before its walk", () => {
  // The largest history of four equal groups that is admitted has 15 of each; 16 pass 1,000 pairs.
  for (const size of [16, 400]) {
    const history = overlapping(size);
    const { count, end } = spend(history, 100_000);
    assert.ok(end.includes("long delta history"), end);
    assert.equal(history.calls.git, 0);
    assert.ok(count <= history.rows.length);
  }
});
/** A finding and its fix, `size` deltas across that fix, and `size` later deltas from their head. */
function parallel(size: number) {
  const { rows, rc, calls } = overlapping(3);
  const [first = {}, , , finding = {}] = rows;
  const sha = (n: number) => (n + 1).toString(16).padStart(40, "0");
  const after = (n: number, from: number) => ({ ...first, head: sha(n), delta_from: sha(from) });
  const all = [
    first,
    { ...finding, head: sha(1) },
    { ...after(2, 1), resolves: ["run1"] },
    ...Array.from({ length: size }, () => after(3, 0)),
    ...Array.from({ length: size }, () => after(4, 3)),
  ].map((row, n) => ({ ...row, run_id: "run" + String(n) }));
  return { rows: all, rc, calls, target: { base: "0".repeat(40), head: sha(4) } };
}
void test("the bounds limit the Git calls and the set operations of an admitted history", () => {
  assert.ok(spend(parallel(31), 1_000_000).end.includes("long delta history"));
  assert.equal(spend(parallel(30), 1_000_000).end, "answer");
  // Overlapping deltas repeat graph reads, but stay within the process budget.
  const wide = overlapping(15);
  assert.equal(spend(wide, 1_000_000).end, "answer");
  assert.ok(wide.calls.git > 0 && wide.calls.git < 400);
});
void test("unsuccessful graph reads are retried within the same 400-request budget", () => {
  const wide = overlapping(15);
  const git = wide.rc.git;
  const rc = {
    ...wide.rc,
    git: (args: readonly string[]) => {
      const result = git(args);
      return args[0] === "rev-parse" || args[1] === "--parents" ? { ...result, code: 1 } : result;
    },
  };
  const { end } = spend({ ...wide, rc }, 1_000_000);
  assert.ok(end.includes("long delta history"), end);
  assert.equal(wide.calls.git, 400);
});

void test("full reviews with resolutions have no delta probe budget", () => {
  const { rc, calls, target } = overlapping(1);
  const full = { ...target, result: "clean", run_id: "full", dirty: false, resolves: [] };
  const later = Array.from({ length: 401 }, (_, i) => ({
    base: target.base,
    head: (i + 5).toString(16).padStart(40, "0"),
    result: "findings",
    finding_classes: { security: 1 },
    run_id: String(i),
    dirty: false,
  }));
  const result = landing(rc, [full, ...later], [[1, full]], target, [], true);
  assert.equal(result.reviews.length, 1);
  assert.ok(calls.git > 400);
});

void test("stable Git answers count once and only prediction can exhaust the budget", () => {
  const { rc, calls } = overlapping(1);
  let predicting = true;
  let replays = 0;
  const git = bounded(
    (args) => {
      if (args[0] === "merge-tree") replays++;
      const result = rc.git(args);
      if (args[0] === "merge-file") return { ...result, code: 3 };
      return args[0] === "merge-base" || args[0] === "config" ? { ...result, code: 1 } : result;
    },
    () => predicting,
  );
  const reads = [
    ["diff-tree", "-r", "a", "b"],
    ["merge-base", "--is-ancestor", "a", "b"],
    ["diff", "--quiet", "a", "b"],
    ["config", "--get", "merge.renormalize"],
    ["merge-file", "--object-id", "--stdout", "a", "b", "c"],
  ];
  for (const args of reads) git(args);
  for (let i = reads.length + 1; i <= 400; i++) {
    const args = ["rev-parse", "--verify", String(i)];
    git(args);
    git(args);
    assert.equal(calls.git, i);
  }
  for (const args of reads) git(args);
  assert.throws(
    () => git(["rev-parse", "--verify", "401"]),
    (err: unknown) => String(err).includes("long delta history"),
  );
  assert.equal(calls.git, 400);
  assert.equal(replays, 0);
  predicting = false;
  git(["merge-tree", "a", "b"]);
  git(["rev-parse", "--verify", "401"]);
  assert.equal(replays, 1);
  assert.equal(calls.git, 402);
});

for (const attempts of [31, 32, 33]) {
  void test(`replay prediction tries at most 32 combinations out of ${attempts}`, (t) => {
    let tried = 0;
    const original = Reflect.get(RangeFacts.prototype, "guess");
    t.mock.method(RangeFacts.prototype, "guess", function (this: RangeFacts) {
      const guesses = original.call(this);
      guesses.next = () => ++tried < attempts;
      return guesses;
    });
    const { end } = spend(parallel(1), 1_000_000);
    if (attempts > 32) assert.ok(end.includes("too many replay answers"), end);
    else assert.equal(end, "answer");
    assert.equal(tried, Math.min(attempts, 32));
  });
}
