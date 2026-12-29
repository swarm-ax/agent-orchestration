// The final review under `post_cap_fix_review: once` against orch.py: before the verdict, without
// a cap decision, and after it. `runCases` compares the output, the exit code and every file.
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import {
  assets,
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  round,
  rounds,
  runCases,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

const PLAIN = "## Orchestration\n\n- Repo-name: r\n";
const option = (value: string): string =>
  `${PLAIN}- Review-options: {"post_cap_fix_review": "${value}"}\n`;
const PREFERRED = assets.replace(
  "providers:",
  "  review:\n    post_cap_fix_review: once\nproviders:",
);

type Pins = { base: string; first: string; head: string };
/** The target at `base`, and a pull request of two commits: `first` was reviewed, `head` is final. */
const pull =
  (policy: string) =>
  ({ commit, git }: Checkout): Pins => {
    commit("AGENTS.md", policy);
    git("update-ref", "refs/remotes/origin/main", "HEAD");
    git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
    const base = git("rev-parse", "HEAD");
    commit("note.txt", "first");
    const first = git("rev-parse", "HEAD");
    commit("note.txt", "final");
    return { base, first, head: git("rev-parse", "HEAD") };
  };

/** Fixed dates and authors give every checkout the same commits. */
function shasOf(policy: string): Pins {
  const work = mkdtempSync("/tmp/dispatch-once-");
  const env = { PATH: process.env.PATH, HOME: work, GIT_AUTHOR_DATE: NOW, GIT_COMMITTER_DATE: NOW };
  const git = (...args: string[]): string => {
    const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    const run = spawnSync("git", ["-C", work, ...author, ...args], { env, encoding: "utf8" });
    return run.stdout.trim();
  };
  const commit = (file: string, text: string): void => {
    writeFileSync(join(work, file), text);
    git("add", file);
    git("commit", "-qm", "policy", "--allow-empty");
  };
  try {
    git("init", "-q");
    return pull(policy)({ work, git, commit });
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

const cycle = "c".repeat(32);

/** The rows and calls of one target policy. */
function fixture(policy: string) {
  const { base, first, head } = shasOf(policy);
  const range = { base, head };
  const ranged = (over: Fields = {}): Fields =>
    receipt({ ...range, review_families: ["claude"], cycle, ...over });
  const spent = rounds(3).map((row) => ({
    ...row,
    base,
    head: first,
    implementer: "gpt-6-astra",
    exact_run: true,
  }));
  const select = (over: Fields = {}): Fields => {
    const { task_shape: _shape, quota_reason_mask: _mask, ...row } = ranged();
    const bound = { event: "select", ts: "2026-03-02T11:30:00+00:00", worker_run: "run-1" };
    const key = "2".repeat(32);
    return {
      ...row,
      ...bound,
      exact_run: true,
      requested: row.rung,
      idempotency_key: key,
      ...over,
    };
  };
  const cap = (over: Fields = {}): Fields => ({
    event: "review-cap",
    repo: "r",
    ref: cleanRef(ref),
    decision: "final-review",
    ts: "2026-03-02T10:00:00+00:00",
    ...range,
    cycle,
    ref_identity: identity,
    ...over,
  });
  const v1 = (over: Fields = {}): Fields =>
    cap({ cap_v1: 1, spend_run: "run-20", candidate: "FIX", fix_origin: [base, head], ...over });
  const claimed = (over: Fields = {}): Fields =>
    v1({
      ts: "2026-03-02T11:30:00+00:00",
      worker_run: "run-1",
      selection: "sel-1",
      exact_run: true,
      ...over,
    });
  const verdict = (over: Fields = {}): Fields =>
    round({
      ref: cleanRef(ref),
      run_id: "run-1",
      exact_run: true,
      ...range,
      result: "clean",
      dirty: false,
      cap_decision: "land",
      cap_cycle: cycle,
      cap_selection: "sel-1",
      ...over,
    });
  const args = (over: Record<string, string | null> = {}): string[] => [
    ...flags({ "--base": base, "--head": head, ...over }),
    "--final-review",
  ];
  const unclaimed = (...tail: Fields[]): string => lines(ranged(), ...spent, ...tail);
  const bound = (...tail: Fields[]): string => unclaimed(v1(), select(), claimed(), ...tail);
  const made = (spec: Case): Case => ({
    prepare: (repo) => void pull(policy)(repo),
    args: args(),
    ...spec,
  });
  return {
    base,
    first,
    head,
    ranged,
    spent,
    cap,
    v1,
    claimed,
    verdict,
    args,
    unclaimed,
    made,
    bound,
  };
}

const once = fixture(option("once"));
const plain = fixture(PLAIN);
const { made, unclaimed, bound, v1, cap, claimed, verdict, args, ranged, spent } = once;

const blocking = { result: "regression", cap_decision: "close-and-redesign" };
await runCases([
  // Without a cap decision, and before the verdict.
  made({
    name: "once, no decision: holds for the final selection",
    ledger: unclaimed(),
    oracleExitCode: 3,
  }),
  made({
    name: "once, the hold keeps the named risk",
    ledger: unclaimed(),
    args: args({ "--risk": "low" }),
    oracleExitCode: 3,
    oracleOutput: pythonRegex("--risk low"),
  }),
  made({ name: "once, a decision before the cycle rows: binds", ledger: unclaimed(cap()) }),
  made({ name: "once, an unclaimed slot: binds", ledger: unclaimed(v1()) }),
  // Python's deduplicated append leaves its lock file: Python runs once on both sandboxes first.
  made({
    name: "once, a claimed slot replays without a row",
    before: args(),
    ledger: bound(),
    oracleOutput: pythonRegex("dispatch verified"),
  }),
  plain.made({
    name: "once by preference, no policy key: binds",
    files: { "assets.yaml": PREFERRED },
    ledger: plain.unclaimed(),
  }),
  made({
    name: "once, another selection holds",
    ledger: unclaimed(v1(), claimed({ selection: "sel-9" })),
    oracleExitCode: 3,
  }),
  made({
    name: "once, another worker holds",
    ledger: unclaimed(v1(), claimed({ worker_run: "run-9" })),
    oracleExitCode: 3,
  }),
  made({
    name: "once, a receipt of another cycle holds",
    ledger: lines(ranged({ cycle: "e".repeat(32) }), ...spent, v1()),
    oracleExitCode: 3,
  }),
  made({
    name: "once, a turn a round used is refused",
    ledger: unclaimed(v1()),
    args: args({ "--worker-run": "run-00" }),
    oracleOutput: pythonRegex("dispatch an independent reviewer"),
  }),
  made({
    name: "once, the author's turn is refused",
    ledger: unclaimed(
      { ...ranged({ run_id: "run-1", role: "implementer" }), event: "complete" },
      v1(),
    ),
    oracleOutput: pythonRegex("dispatch an independent reviewer"),
  }),
  made({
    name: "once, a bound receipt on an unclaimed slot holds",
    ledger: unclaimed(v1(), claimed({ worker_run: undefined, selection: undefined }), {
      ...ranged(),
      event: "select",
      worker_run: "run-1",
      exact_run: true,
      requested: ranged().rung,
    }),
    oracleExitCode: 3,
  }),
  made({
    name: "once, a worker bound to a prior reservation needs a fresh turn",
    ledger: unclaimed(
      cap({ head: once.first }),
      cap({ head: once.first, worker_run: "run-1", selection: "sel-previous", exact_run: true }),
      v1(),
    ),
    oracleExitCode: 3,
    oracleOutput: pythonRegex("fresh selection and worker IDs"),
  }),
  // After the verdict.
  made({ name: "once, a landed verdict holds", ledger: bound(verdict()), oracleExitCode: 3 }),
  made({
    name: "once, a closed verdict holds",
    ledger: bound(verdict(blocking)),
    oracleExitCode: 3,
  }),
  made({
    name: "once, a closed verdict holds another head",
    ledger: bound(verdict(blocking)),
    args: args({ "--head": once.first }),
    defers: true,
  }),
  made({
    name: "once, a verdict with findings on the fix holds",
    ledger: bound(verdict({ result: "findings", finding_classes: { "false-pass": 1 } })),
    oracleOutput: pythonRegex("corrected review has findings"),
  }),
  made({
    name: "once, a verdict of another cycle holds",
    ledger: bound(verdict({ cap_cycle: "e".repeat(32) })),
    oracleOutput: pythonRegex("restore the bound final verdict"),
  }),
  made({
    name: "once, under the cap with a versioned reservation prints the recovery action",
    ledger: lines(ranged(), spent[0] ?? {}, v1()),
    oracleExitCode: 3,
    oracleOutput: pythonRegex("restore post_cap_fix_review to once"),
  }),
  made({
    name: "once, a close decision stays Python's",
    ledger: bound(verdict(), cap({ decision: "close-and-redesign" })),
    defers: true,
  }),
  // The default policy, before and after `cap_decision`.
  plain.made({
    name: "default, before the verdict: claims",
    ledger: plain.unclaimed(plain.cap()),
  }),
  plain.made({
    name: "default, after a landed verdict: holds",
    ledger: plain.unclaimed(
      plain.cap(),
      plain.cap({ worker_run: "run-1", selection: "sel-1", exact_run: true }),
      plain.verdict({ cap_cycle: undefined, cap_selection: undefined }),
    ),
    oracleExitCode: 3,
  }),
]);
