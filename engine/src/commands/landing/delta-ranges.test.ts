// Autonomous unit tests for `delta-ranges.ts` (`preserves` rejects invalid/missing/symbolic SHAs).
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { landing, preserves, watchRecovery } from "./delta-ranges.ts";
import { LandingError } from "./stop.ts";

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: "Test",
  GIT_AUTHOR_EMAIL: "test@example.invalid",
  GIT_COMMITTER_NAME: "Test",
  GIT_COMMITTER_EMAIL: "test@example.invalid",
};

void test("preserves rejects invalid, missing, and symbolic identical SHAs and accepts real commits", () => {
  const dir = mkdtempSync(join(tmpdir(), "delta-ranges-"));
  try {
    const run = (...args: string[]) =>
      execFileSync("git", ["-C", dir, ...args], { env: GIT_ENV, encoding: "utf8" }).trim();
    run("init", "-q", "-b", "main");
    writeFileSync(join(dir, "index.txt"), "base\n");
    run("add", "index.txt");
    run("commit", "-qm", "base");
    const base = run("rev-parse", "HEAD");
    writeFileSync(join(dir, "index.txt"), "head\n");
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

void test("delta predecessor walk terminates on a 1,100-round chain containing a cycle", () => {
  const base = "0".repeat(40);
  const heads = Array.from({ length: 1100 }, (_, n) => (n + 1).toString(16).padStart(40, "0"));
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
  const git = (args: readonly string[]) => {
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
  let replays = 0;
  const git = (args: readonly string[]) => {
    if (args.includes("merge-tree") || args.includes("--remerge-diff")) replays++;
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
    replays: () => replays,
    target: { base, head: sha(3 * size) },
    rc: rc as unknown as Parameters<typeof landing>[0],
  };
}
/** A finding and its fix, `size` deltas across that fix, and `size` later deltas from their head. */
function parallel(size: number) {
  const { rows, rc, replays } = overlapping(3);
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
  return { rows: all, rc, replays, target: { base: "0".repeat(40), head: sha(4) } };
}

for (const [name, history, expected] of [
  ["A1: long overlapping history", overlapping(400), "hold"],
  ["A2: overlapping spans below the former bound", overlapping(15), "hold"],
  ["A2: parallel spans below the former bound", parallel(30), "nested delta qualification"],
] as const)
  void test(name, { timeout: 120_000 }, () => {
    const { rc, rows, target, replays } = history;
    let outcome = "answer";
    try {
      landing(rc, rows, [[rows.length, rows.at(-1) ?? {}]], target, [], true);
    } catch (error) {
      if (!(error instanceof Error)) throw error;
      outcome = error instanceof LandingError ? "hold" : error.message;
    }
    assert.deepEqual([outcome, replays()], [expected, 0]);
  });
void test("recovery cannot initiate the first replay after the last journal check", () => {
  let calls = 0;
  const watch = watchRecovery(
    () => {
      calls++;
      throw new Error("unexpected replay");
    },
    () => false,
  );
  assert.equal(watch.enter?.(), false);
  assert.throws(() => watch.git(["merge-tree", "--write-tree"]));
  assert.equal(calls, 0);
});
