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
    select,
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
  ...(
    [
      ["legacy select", [once.select({ exact_run: undefined }), claimed({ cycle: undefined })]],
      ["exact select", [once.select(), claimed({ cycle: undefined })]],
      ["unclaimed slot", [v1({ cycle: undefined })]],
    ] as const
  ).map(([label, tail]) =>
    made({
      name: `once, ${label} with a missing reservation cycle defers`,
      ledger: unclaimed(v1(), ...tail),
      defers: true,
      oracleExitCode: 1,
    }),
  ),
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
    name: "once, a moved head is answered before a closed verdict",
    ledger: bound(verdict(blocking)),
    args: args({ "--head": once.first }),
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

// `review-round --resolves` writes its round again, under the same `run_id`. Each case is a cycle
// whose rounds Python folds to one row a turn before it counts them or looks for the spend.
const [one = {}, two = {}, three = {}] = spent;
const amended = (row: Fields, over: Fields = {}): Fields => ({
  ...row,
  resolves: ["run-old"],
  resolves_added: ["run-old"],
  resolves_amended_at: "2026-03-01T12:00:00+00:00",
  ...over,
});
const turns = (...rows: Fields[]): string => lines(ranged(), ...rows);
const findings = { result: "findings", finding_classes: { "false-pass": 1 } };
const review = flags({ "--selection": "sel-1" });
const SPEND = pythonRegex("restore the original spend receipt");
const passes = (name: string, ledger: string): Case =>
  made({ name: `amended round, ${name}`, ledger, oracleExitCode: 0 });
const holds = (name: string, ledger: string, oracleOutput: RegExp): Case =>
  made({ name: `amended round, ${name}`, ledger, oracleExitCode: 3, oracleOutput });
await runCases([
  passes("one amendment before the spend: binds", turns(one, two, amended(two), three, v1())),
  passes(
    "two amendments of one turn: binds",
    turns(
      one,
      amended(one),
      amended(one, { resolves: ["run-old", "run-older"] }),
      two,
      three,
      v1(),
    ),
  ),
  passes("each turn amended: binds", turns(...spent.flatMap((row) => [row, amended(row)]), v1())),
  passes(
    "another result and classes: binds",
    turns(one, { ...two, ...findings }, amended(two, { result: "clean" }), three, v1()),
  ),
  passes("an earlier turn amended after the spend: binds", turns(...spent, amended(one), v1())),
  passes("an amendment after the decision: binds", turns(...spent, v1(), amended(two))),
  passes(
    "the spend amended with its range: binds",
    turns(one, two, { ...three, head: once.head }, amended(three), v1()),
  ),
  // Counted twice, an amended turn would make an earlier turn the spend that the decision names.
  holds(
    "a decision that names an earlier turn",
    turns(one, amended(one), two, three, v1({ spend_run: "run-10" })),
    SPEND,
  ),
  holds(
    "a decision that names the amended turn",
    turns(one, two, amended(one), three, v1({ spend_run: "run-00" })),
    SPEND,
  ),
  holds(
    "the spend's old range is not read",
    turns(one, two, three, amended(three, { head: once.head }), v1()),
    SPEND,
  ),
  holds(
    "the spend's old implementer is not read",
    turns(one, two, three, amended(three, { implementer: undefined }), v1()),
    pythonRegex("restore the ordinary review that exhausted max_rounds"),
  ),
  holds(
    "under the cap once folded",
    turns(one, amended(one), two, v1()),
    pythonRegex("restore post_cap_fix_review to once"),
  ),
  holds(
    "an amended verdict is read as it stands",
    bound(verdict(findings), amended(verdict())),
    pythonRegex("action:"),
  ),
  holds(
    "an amended verdict closes",
    bound(verdict(), amended(verdict(blocking))),
    pythonRegex("recorded final verdict"),
  ),
  // The ordinary review cap, without a final review.
  plain.made({
    name: "amended round, two turns leave the cap open",
    args: review,
    ledger: lines(receipt(), one, two, amended(two)),
    oracleExitCode: 0,
  }),
  plain.made({
    name: "amended round, three turns reach the cap",
    args: review,
    ledger: lines(receipt(), one, two, amended(two), three),
    oracleExitCode: 3,
    oracleOutput: pythonRegex("review-round --cap"),
  }),
]);

// Python folds an encoded turn onto a legacy decoded spelling over the rounds and the `review-cap`
// rows together, so a mix of the two is its answer. Exact rows alone never fold.
const legacy = (row: Fields, over: Fields = {}): Fields => ({
  ...row,
  exact_run: undefined,
  ...over,
});
const OK = pythonRegex("dispatch-check: ok");
const plainClaim = (over: Fields = {}): Fields =>
  plain.cap({ worker_run: "run-1", selection: "sel-1", exact_run: true, ...over });
await runCases([
  plain.made({
    name: "default, a legacy claim without a selection key replays",
    ledger: plain.unclaimed(plain.select(), legacy(plainClaim({ selection: undefined }))),
    oracleExitCode: 0,
  }),
  plain.made({
    name: "default, an explicit null selection tells the caller to omit the selection",
    ledger: plain.unclaimed(plain.select(), legacy(plainClaim({ selection: null }))),
    oracleExitCode: 1,
    oracleOutput: pythonRegex("with omit --selection and --worker-run=run-1"),
  }),
  plain.made({
    name: "default, a legacy select replay preserves its non-exact marker in the check",
    ledger: plain.unclaimed(legacy(plain.select()), plainClaim()),
    oracleExitCode: 0,
  }),
  plain.made({
    name: "default, an observation replays a legacy select with its unique encoded spelling",
    args: [
      ...plain.args({
        "--worker-run": null,
        "--provider": null,
        "--model": null,
        "--effort": null,
        "--service-tier": null,
      }),
      "--observed",
      "obs.json",
    ],
    prepare: (repo) => {
      pull(PLAIN)(repo);
      const view = { providerInstanceId: "claude", model: "claude-opus-5-5", effort: "high" };
      writeFileSync(
        join(repo.work, "obs.json"),
        JSON.stringify({ ...view, childRunId: "run%2D1", serviceTier: "default" }),
      );
    },
    ledger: plain.unclaimed(legacy(plain.select()), plainClaim({ worker_run: "run%2D1" })),
    oracleExitCode: 0,
    oracleOutput: pythonRegex("recorded turn: run-1;"),
  }),
  plain.made({
    name: "default, a bound cap can precede the first select binding",
    ledger: plain.unclaimed(plainClaim()),
    oracleExitCode: 0,
  }),
  plain.made({
    name: "default, a turn that already reviewed cannot claim the final slot",
    ledger: plain.unclaimed(plain.cap(), round({ ref: cleanRef(ref), run_id: "run-1" })),
    oracleExitCode: 3,
    oracleOutput: pythonRegex("dispatch a fresh reviewer turn"),
  }),
]);
const taken = (over: Fields = {}): Fields =>
  cap({ head: once.first, selection: "sel-previous", exact_run: true, ...over });
await runCases([
  made({
    name: "once, a legacy cap without an identity snapshot defers",
    defers: true,
    oracleOutput: pythonRegex("current=same shadow=unresolved"),
    ledger: unclaimed(cap({ ref_identity: undefined })),
  }),
  made({
    name: "once, a pre-versioned row after the versioned slot does not own its turn",
    ledger: unclaimed(v1(), taken({ worker_run: "run-1" })),
  }),
  made({
    name: "once, the spend witness cannot be reused as the selection",
    args: args({ "--selection": "run-20" }),
    ledger: lines(ranged({ run_id: "run-20" }), ...spent, v1()),
    oracleExitCode: 3,
    oracleOutput: pythonRegex("fresh selection and worker IDs"),
  }),
]);
const earlier = taken({ worker_run: "run-00" });
const percent = (row: Fields): Fields => ({
  ...row,
  run_id: String(row.run_id).replace("-", "%2D"),
});
const encoded = (name: string, ledger: string, oracleOutput: RegExp): Case =>
  made({ name: `encoded turn, ${name}`, ledger, oracleOutput, defers: true });
const aliased = (over: Fields): string =>
  turns(legacy(one), { ...one, run_id: "run%2D00" }, two, three, earlier, v1(over));
await runCases([
  encoded(
    "a legacy verdict beside an exact spelling of its turn",
    bound(
      legacy(verdict()),
      verdict({
        run_id: "run%2D1",
        cap_decision: undefined,
        cap_cycle: undefined,
        cap_selection: undefined,
      }),
    ),
    pythonRegex("recorded final verdict"),
  ),
  encoded("an exact cap turn keeps two rounds apart", aliased({}), SPEND),
  encoded("the spend of the rounds Python keeps apart", aliased({ spend_run: "run-10" }), OK),
  encoded(
    "legacy rounds beside an exact encoded cap turn",
    turns(...spent.map((row) => legacy(row)), taken({ worker_run: "run%2D20" }), v1()),
    SPEND,
  ),
  encoded(
    "a legacy cap turn beside exact rounds",
    turns(...spent, taken({ worker_run: "run%2D9", exact_run: undefined }), v1()),
    OK,
  ),
  // Python reads the `run_id` of a round and the `worker_run` of a cap; the other field is dropped.
  encoded(
    "a legacy round with another worker_run",
    turns(legacy(one), legacy(one, { run_id: "run%2D00", worker_run: "other" }), two, three, v1()),
    OK,
  ),
  encoded(
    "a legacy round whose worker_run is the encoded one",
    turns(legacy(one, { worker_run: "run%2D00" }), two, three, v1()),
    OK,
  ),
  encoded(
    "a legacy cap whose run_id is the encoded one",
    turns(...spent, taken({ run_id: "run%2D9", worker_run: "run-9", exact_run: undefined }), v1()),
    OK,
  ),
  encoded(
    "a legacy cap whose worker_run is the encoded one",
    turns(...spent, taken({ run_id: "run-9", worker_run: "run%2D9", exact_run: undefined }), v1()),
    OK,
  ),
  passes(
    "an exact cap with two spellings: binds",
    turns(...spent, taken({ run_id: "run%2D9", worker_run: "run-9" }), v1()),
  ),
  passes(
    "every turn exact and encoded: binds",
    turns(
      ...spent.flatMap((row) => [percent(row), amended(percent(row))]),
      taken({ worker_run: "run%2D9" }),
      v1({ spend_run: "run%2D20" }),
    ),
  ),
  // An unclaimed reservation names no turn: exact rounds stay native beside it.
  passes(
    "exact encoded rounds: binds",
    turns({ ...one, run_id: "run%2D00" }, two, amended(two), three, v1()),
  ),
  // The default policy folds the same rows.
  ...["run-9", "run%2D20"].map((worker_run) =>
    plain.made({
      name: `encoded turn, default policy, legacy rounds beside the cap turn ${worker_run}`,
      ledger: lines(
        plain.ranged(),
        ...plain.spent.map((row, at) => legacy(row, at === 0 ? { run_id: "run%2D00" } : {})),
        plain.cap({ worker_run, selection: "sel-9", exact_run: true }),
      ),
      oracleExitCode: 3,
      defers: true,
    }),
  ),
  plain.made({
    name: "encoded turn, default policy, plain legacy rounds beside an encoded cap turn",
    ledger: lines(
      plain.ranged(),
      ...plain.spent.map((row) => legacy(row)),
      plain.cap({ worker_run: "run%2D20", selection: "sel-9", exact_run: true }),
    ),
    defers: true,
  }),
]);
