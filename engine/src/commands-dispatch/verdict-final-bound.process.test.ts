// A receipt that pins a final range, and a final review already claimed, against orch.py. Every
// refusal must leave both ledgers byte for byte as they were.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import test from "node:test";

import { guardDefer } from "../../tooling/parity/write-guard.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  flags,
  identity,
  lines,
  NOW,
  receipt,
  ref,
  round,
  rounds,
  sandbox,
  type Case,
  type Checkout,
  type Fields,
} from "./verdict-harness.process.test.ts";

type Range = { base: string; head: string };
const POLICY = "## Orchestration\n\n- Repo-name: r\n";
const ONCE = `${POLICY}- Review-options: {"post_cap_fix_review": "once"}\n`;

/** The target at `base`, and a pull request of two commits: `first` was reviewed, `head` is final. */
const pull =
  (policy: string) =>
  ({ commit, git }: Checkout): Range & { first: string } => {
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
function shasOf(policy: string): Range & { first: string } {
  const work = mkdtempSync("/tmp/dispatch-bound-final-");
  const env = {
    PATH: process.env.PATH,
    HOME: work,
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_DATE: NOW,
  };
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

const never = shasOf(POLICY);
const once = shasOf(ONCE);
const { base, head } = never;
const range = { base, head };
const OTHER = "d".repeat(40);
const cycle = "c".repeat(32);

const ranged = (over: Fields = {}): Fields =>
  receipt({ ...range, review_families: ["claude"], cycle, ...over });
const select = (over: Fields = {}): Fields => {
  const { task_shape: _shape, quota_reason_mask: _mask, ...row } = ranged();
  return {
    ...row,
    event: "select",
    ts: "2026-03-02T11:30:00+00:00",
    worker_run: "run-1",
    exact_run: true,
    requested: row.rung,
    idempotency_key: "2".repeat(32),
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
const claimed = (over: Fields = {}): Fields =>
  cap({
    ts: "2026-03-02T11:30:00+00:00",
    worker_run: "run-1",
    selection: "sel-1",
    exact_run: true,
    ...over,
  });
const final = (over: Record<string, string | null> = {}): string[] => [
  ...flags({ "--base": base, "--head": head, ...over }),
  "--final-review",
];
const plain = (policy: string) => (repo: Checkout) => void pull(policy)(repo);
const bound = (...tail: Fields[]): string =>
  lines(ranged(), ...rounds(3), cap(), select(), ...tail);

type Expected = {
  /** Neither side may pass it, and the engine leaves the answer to Python. */
  defers?: boolean;
  rc: number;
  /** What the output must hold, so that both sides cannot agree on the wrong answer. */
  says: string;
};
type Spec = Case &
  Expected & {
    /** Python learns that the receipt is bound inside the append, whose empty lock file it leaves. */
    oracleLock?: true;
    /** The rows a pass appends; a replay adds only its check. */
    adds?: number;
  };

function check(spec: Spec): void {
  const root = realpathSync(mkdtempSync("/tmp/dispatch-bound-"));
  try {
    const [engine, oracle] = ["a", "b"].map((name) => {
      mkdirSync(join(root, name));
      return sandbox({ prepare: plain(POLICY), ...spec }, join(root, name));
    });
    assert.ok(engine && oracle);
    const ledger = (side: { home: string }): string => join(side.home, "ledger.jsonl");
    const seed = readFileSync(ledger(engine), "utf8");
    const before = engine.state();
    const args = spec.args ?? final();
    const env = {
      cwd: engine.cwd,
      assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
      repoRoot: engine.work,
      env: engine.env,
    };
    const actual = guardDefer(["dispatch-check", ...args], () => runDispatchCheck(args, env));
    const expected = oracle.python(args);
    assert.equal(expected.status, spec.rc, expected.stdout + expected.stderr);
    assert.ok(expected.stdout.includes(spec.says), expected.stdout);
    const passes = spec.rc === 0;
    assert.equal(expected.stdout.includes("dispatch-check: ok"), passes);
    if (!passes) assert.equal(readFileSync(ledger(oracle), "utf8"), seed, "Python wrote a row");
    if (spec.defers === true) {
      assert.equal(actual.status, "defer", JSON.stringify(actual));
      assert.deepEqual(engine.state(), before, "a defer writes nothing");
      return;
    }
    assert.ok(actual.status === "handled", JSON.stringify(actual));
    assert.equal(actual.stdout.replaceAll(engine.work, oracle.work), expected.stdout);
    assert.equal(actual.stderr, expected.stderr);
    assert.equal(actual.exitCode, expected.status);
    const state = oracle.state();
    if (spec.oracleLock === true) delete state["home/ledger.jsonl.write.lock.sqlite"];
    assert.deepEqual(engine.state(), state);
    const written = readFileSync(ledger(engine), "utf8");
    assert.equal(written.slice(0, seed.length), seed);
    const added = written.slice(seed.length);
    if (passes) assert.equal(added.split("\n").length - 1, spec.adds ?? 1);
    else assert.equal(added, "", "a refusal writes no row");
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}
const run = (group: string, specs: readonly Spec[]): void => {
  for (const spec of specs) void test(`${group}: ${spec.name}`, () => check(spec));
};

const retry = { rc: 1, says: `--final-review --base ${base} --head ${head} --selection=sel-1` };
const observedTurn: Partial<Case> = {
  args: ["--ref", ref, "--selection", "sel-1", "--now", NOW, "--observed", "obs.json"],
  prepare: (repo) => {
    pull(POLICY)(repo);
    const seen = { providerInstanceId: "claude", model: "claude-opus-5-5", effort: "high" };
    const turn = { childRunId: "run-1", childThreadId: "thread-1", serviceTier: "default" };
    writeFileSync(join(repo.work, "obs.json"), JSON.stringify({ ...seen, ...turn }));
  },
};
run("a ranged receipt without --final-review", [
  { name: "bound", ...retry, args: flags(), ledger: bound(claimed()) },
  { name: "unbound", ...retry, args: flags(), ledger: lines(ranged(), cap()) },
  {
    name: "its paths and harness stay in the retry",
    ...retry,
    says: "orch.py --harness t3 dispatch-check",
    args: [...flags({ "--harness": "t3" }), "--repo-dir", "work", "--ledger", "home/ledger.jsonl"],
    cwd: "..",
    ledger: bound(claimed()),
  },
  {
    name: "before a different turn, ref or setting",
    ...retry,
    args: flags({ "--worker-run": "run-9", "--ref": "github.com/o/r#13", "--effort": "low" }),
    ledger: bound(claimed()),
  },
  {
    name: "before the role",
    ...retry,
    args: flags(),
    ledger: lines(ranged({ role: "implementer" })),
  },
  {
    name: "a forge URL",
    ...retry,
    says: "--ref https://github.com/o/r/pull/12 --final-review",
    args: flags({ "--ref": "https://github.com/o/r/pull/12" }),
    ledger: lines(ranged({ ref: cleanRef("https://github.com/o/r/pull/12") })),
  },
  {
    name: "before the scope of a shorthand receipt",
    ...retry,
    says: "dispatch-check --ref '#5' --final-review",
    args: flags({ "--ref": "#6" }),
    ledger: lines(ranged({ ref: "#5", exact_shorthand: true, ref_identity: undefined })),
  },
  {
    name: "half a range defers",
    defers: true,
    rc: 1,
    says: "action: run orch.py dispatch-check",
    args: flags(),
    ledger: lines(ranged({ head: null })),
  },
  {
    name: "an unusual ref defers",
    defers: true,
    ...retry,
    args: flags(),
    ledger: lines(ranged({ ref: "é#12" })),
  },
  {
    name: "a turn read from the observation",
    ...retry,
    says: "--selection=sel-1 --observed obs.json",
    ...observedTurn,
    ledger: lines(ranged(), cap()),
  },
  {
    name: "a bound turn read from the observation defers",
    defers: true,
    ...retry,
    says: "--selection=sel-1 --observed obs.json",
    ...observedTurn,
    ledger: bound(claimed()),
  },
  {
    name: "a named repository defers",
    defers: true,
    ...retry,
    args: flags({ "--repo-name": "r" }),
    ledger: bound(claimed()),
  },
]);

const verified = { rc: 0, says: "none; dispatch verified" };
const consumed = { rc: 3, says: "action: run orch.py review-round --cap" };
const UNDATED = { cycle: undefined, ts: undefined };
const T3 = "run:thread:thread%3Aabc:turn%3A1";
run("a bound final review", [
  { name: "replays its claim", ...verified, ledger: bound(claimed()) },
  {
    name: "replays an encoded turn",
    ...verified,
    args: final({ "--worker-run": T3 }),
    ledger: lines(
      ranged(),
      ...rounds(3).map((row) => ({ ...row, exact_run: true })),
      cap(),
      select({ worker_run: T3 }),
      claimed({ worker_run: T3 }),
    ),
  },
  {
    name: "an encoded turn beside an inexact round defers",
    defers: true,
    ...verified,
    args: final({ "--worker-run": T3 }),
    ledger: lines(
      ranged(),
      ...rounds(3),
      cap(),
      select({ worker_run: T3 }),
      claimed({ worker_run: T3 }),
    ),
  },
  {
    name: "an unclaimed slot refuses a bound receipt",
    rc: 1,
    says: "receipt already bound; rerun select with a fresh --run-id",
    oracleLock: true,
    ledger: bound(),
  },
  {
    name: "a slot another turn consumed holds",
    ...consumed,
    ledger: bound(claimed({ worker_run: "run-9", selection: "sel-9" })),
  },
  {
    name: "a consumed slot holds a receipt with no turn yet",
    ...consumed,
    ledger: lines(ranged(), ...rounds(3), cap(), claimed({ worker_run: "run-9" })),
  },
  {
    name: "the hold names the checkout and ledger of the call",
    ...consumed,
    says: "--repo-dir",
    args: [...final(), "--repo-dir", "work", "--ledger", "home/ledger.jsonl"],
    cwd: "..",
    ledger: bound(claimed({ worker_run: "run-9" })),
  },
  {
    name: "a slot claimed with another selection refuses",
    rc: 1,
    says: "with --selection=sel-9 and --worker-run=run-1",
    ledger: bound(claimed({ selection: "sel-9" })),
  },
  ...(
    [
      ["an exact replay", bound(claimed(UNDATED))],
      ["an unclaimed slot", lines(ranged(), ...rounds(3), cap(UNDATED), select())],
      ["another selection", bound(claimed({ ...UNDATED, selection: "sel-9" }))],
    ] as const
  ).map(([name, ledger]) => ({
    name: `${name} of a decision without cycle and ts defers`,
    defers: true,
    rc: 1,
    says: "restore the timestamp of the original review-cap decision",
    ledger,
  })),
  {
    name: "a recorded verdict holds before the context flags",
    ...consumed,
    args: [...final(), "--risk", "high"],
    ledger: bound(
      claimed(),
      round({
        ref: cleanRef(ref),
        run_id: "run-1",
        exact_run: true,
        ...range,
        cap_decision: "land",
      }),
    ),
  },
  {
    name: "another context refuses before the slot",
    rc: 1,
    says: "match --risk 'high'",
    args: [...final(), "--risk", "high"],
    ledger: bound(claimed({ worker_run: "run-9" })),
  },
  {
    name: "another worker run defers",
    defers: true,
    rc: 1,
    says: "with --worker-run=run-1",
    args: final({ "--worker-run": "run-9" }),
    ledger: bound(claimed()),
  },
  {
    name: "another head is answered with the receipt's range",
    ...retry,
    args: final({ "--head": OTHER }),
    ledger: bound(claimed()),
  },
  {
    name: "another base is answered with the receipt's range",
    ...retry,
    args: final({ "--base": OTHER }),
    ledger: bound(claimed()),
  },
  {
    name: "a verdict of another range defers",
    defers: true,
    rc: 3,
    says: "action: ",
    ledger: bound(
      claimed(),
      round({
        ref: cleanRef(ref),
        run_id: "run-1",
        exact_run: true,
        base,
        head: never.first,
        cap_decision: "close-and-redesign",
      }),
    ),
  },
  {
    name: "a legacy claim replays the same literal turn",
    ...verified,
    ledger: bound(claimed({ exact_run: undefined })),
  },
  {
    name: "a non-ASCII worker defers",
    defers: true,
    ...verified,
    ledger: lines(ranged(), ...rounds(3), cap(), select({ worker: "é" }), claimed()),
  },
]);

const { first, ...oncePins } = once;
const spent = { base: once.base, head: first, implementer: "gpt-6-astra", exact_run: true };
const v1 = {
  ...oncePins,
  cap_v1: 1,
  spend_run: "run-20",
  candidate: "FIX",
  fix_origin: [once.base, once.head],
};
const verdict = (over: Fields = {}): Fields =>
  round({
    ref: cleanRef(ref),
    run_id: "run-1",
    exact_run: true,
    ...oncePins,
    result: "clean",
    dirty: false,
    cap_decision: "land",
    cap_cycle: cycle,
    cap_selection: "sel-1",
    ...over,
  });
const corrected = (...tail: Fields[]): Partial<Case> => ({
  prepare: plain(ONCE),
  args: final({ "--base": once.base, "--head": once.head }),
  ledger: lines(
    ranged(oncePins),
    ...rounds(3).map((row) => ({ ...row, ...spent })),
    cap(v1),
    select(oncePins),
    claimed(v1),
    ...tail,
  ),
});
/** `origin`'s policy turns the cycle on and names `upstream`, whose own policy is `policy`. */
const redirected =
  (policy: string) =>
  (repo: Checkout): void => {
    pull(ONCE)(repo);
    repo.git("remote", "add", "upstream", "git@github.com:o/up.git");
    for (const [remote, text] of [
      ["origin", NAMED],
      ["upstream", policy],
    ] as const) {
      repo.git("checkout", "-q", "--detach", once.base);
      repo.commit("AGENTS.md", text);
      repo.git("update-ref", `refs/remotes/${remote}/main`, "HEAD");
      repo.git("symbolic-ref", `refs/remotes/${remote}/HEAD`, `refs/remotes/${remote}/main`);
    }
    repo.git("checkout", "-q", "--detach", once.head);
  };
const NAMED = `${ONCE}- Prod-remote: upstream\n`;
/** The same cycle under a ref no remote matches: the default remote anchors it and may redirect. */
const redirect = (policy: string): Partial<Case> => {
  const parsed = (corrected(verdict()).ledger ?? "").trimEnd().split("\n");
  const rows = parsed.map((line) => JSON.parse(line) as Fields);
  // A local ref cannot prove its binding, so the receipt has none.
  const unbound = rows.filter((row) => row.event !== "select");
  return {
    prepare: redirected(policy),
    args: final({ "--ref": "task-1", "--base": once.base, "--head": once.head }),
    ledger: lines(...unbound.map((row) => ({ ...row, ref: "task-1", ref_identity: undefined }))),
  };
};
const recorded = { rc: 3, says: "action: rerun land-check for the recorded final verdict\n" };
run("a correction cycle", [
  { name: "a landed verdict holds", ...recorded, ...corrected(verdict()) },
  {
    name: "a blocking verdict holds",
    ...recorded,
    ...corrected(verdict({ result: "regression", cap_decision: "close-and-redesign" })),
  },
  {
    name: "a recorded verdict holds another turn and selection too",
    ...recorded,
    ...corrected(verdict()),
    args: final({ "--base": once.base, "--head": once.head, "--complexity": "hard" }),
  },
  {
    name: "a claim without its verdict replays without a row",
    ...verified,
    ...corrected(),
    oracleLock: true,
    adds: 0,
  },
  {
    name: "a landed correction with findings holds",
    rc: 3,
    says: "corrected review has findings",
    ...corrected(verdict({ result: "findings", finding_classes: { "false-pass": 1 } })),
  },
  {
    name: "a verdict of another cycle holds",
    rc: 3,
    says: "restore the bound final verdict",
    ...corrected(verdict({ cap_cycle: "e".repeat(32) })),
  },
  {
    name: "a target that confirms the redirect defers",
    defers: true,
    ...recorded,
    ...redirect(NAMED),
  },
  {
    name: "a redirect its target does not confirm defers",
    defers: true,
    rc: 3,
    says: "restore post_cap_fix_review to once",
    ...redirect(ONCE),
  },
  {
    name: "a redirect to a target without the cycle defers",
    defers: true,
    rc: 3,
    says: "restore post_cap_fix_review to once",
    ...redirect(`${POLICY}- Prod-remote: upstream\n`),
  },
  {
    name: "a closed cap defers",
    defers: true,
    ...consumed,
    ...corrected(verdict(), cap({ decision: "close-and-redesign" })),
  },
]);

// The ledger moves while the check waits: the answer is the one of the ledger under the lock.
const raced = (name: string, row: Fields, start: string, says: string, rc: number): void =>
  void test(`lock wait: ${name}`, () => {
    const root = realpathSync(mkdtempSync("/tmp/dispatch-bound-race-"));
    try {
      const [engine, oracle] = ["a", "b"].map((side) => {
        mkdirSync(join(root, side));
        const spec = { name, ledger: start, prepare: plain(POLICY) };
        return sandbox(spec, join(root, side));
      });
      assert.ok(engine && oracle);
      const path = join(engine.home, "ledger.jsonl");
      const moved = start + lines(row);
      writeFileSync(join(oracle.home, "ledger.jsonl"), moved);
      const actual = runDispatchCheck(
        final(),
        {
          cwd: engine.cwd,
          assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: engine.work,
          env: engine.env,
        },
        {
          beforeLock: (attempt) => {
            if (attempt === 0) writeFileSync(path, moved);
          },
        },
      );
      const expected = oracle.python(final());
      assert.equal(expected.status, rc, expected.stdout);
      assert.ok(actual.status === "handled", JSON.stringify(actual));
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.exitCode, rc);
      assert.ok(actual.stdout.includes(says), actual.stdout);
      assert.equal(readFileSync(path, "utf8"), moved);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
raced(
  "another turn takes the slot",
  claimed({ worker_run: "run-9", selection: "sel-9" }),
  lines(ranged(), ...rounds(3), cap()),
  consumed.says,
  3,
);
raced(
  "the verdict is recorded",
  round({ ref: cleanRef(ref), run_id: "run-1", exact_run: true, ...range, cap_decision: "land" }),
  bound(claimed()),
  consumed.says,
  3,
);
