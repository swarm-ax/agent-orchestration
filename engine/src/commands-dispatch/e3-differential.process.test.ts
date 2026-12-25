// Mandatory design.md §6.1 end-to-end differential matrix for dispatch-check (E3).
// Invariant: for every (S0, Δ) cell through the real runDispatchCheck entrypoint,
// fast(S0 -> S1) == fresh(S1) on status, exit code, hold/action stdout, stderr, and ledger state;
// and reloadCount == 0 for disjoint writes.
import assert from "node:assert/strict";
import {
  appendFileSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { cleanRef } from "../projection/clean-ref.ts";
import { runDispatchCheck } from "./entry.ts";
import {
  assets,
  flags,
  lines,
  NOW,
  receipt,
  ref as prRef,
  round,
  rounds,
  sandbox,
  type Case,
  type Fields,
  type Sandbox,
} from "./verdict-harness.process.test.ts";

const handedOff = { _AO_HANDED_OFF: "1" };
const localId = (local: string, repo = "r"): Fields => ({
  version: 1,
  kind: "local",
  namespace: repo,
  local_id: local,
});

type Mutation = {
  name: string;
  /** True when the mutation is disjoint and MUST cause 0 reloads. */
  disjoint?: boolean;
  apply: (box: Sandbox) => void;
};

type TargetAxis = {
  name: string;
  spec: Case;
  args: string[];
  /** True when S0 itself already defers/refuses before reaching the lock. */
  preLockExit?: boolean;
  mutations: readonly Mutation[];
};

const appendRow =
  (row: Fields): ((box: Sandbox) => void) =>
  (box) =>
    appendFileSync(join(box.home, "ledger.jsonl"), lines(row));
const mut = (name: string, row: Fields, disjoint = false): Mutation => ({
  name,
  ...(disjoint ? { disjoint: true } : {}),
  apply: appendRow({ ts: NOW, ...row }),
});

const NOISE_MUTATION: Mutation = {
  name: "usage + gate + quota-sample",
  disjoint: true,
  apply: (box) =>
    appendFileSync(
      join(box.home, "ledger.jsonl"),
      lines(
        { event: "usage", ts: NOW, repo: "r", ref: "#12", tokens: 99 },
        { event: "gate", ts: NOW, gate: "land-check", result: "pass" },
        { event: "quota-sample", ts: NOW, provider: "claude", pct: 50 },
      ),
    ),
};

const DISJOINT_MUTATIONS: readonly Mutation[] = [
  NOISE_MUTATION,
  {
    name: "stalled-tick + board-nudge + runtime-evidence without ref",
    disjoint: true,
    apply: (box) =>
      appendFileSync(
        join(box.home, "ledger.jsonl"),
        lines(
          { event: "stalled-tick", ts: NOW, classification: "stalled" },
          { event: "board-nudge", ts: NOW, repo: "r", reason: "ping" },
          { event: "runtime-evidence", ts: NOW, probe: "ok" },
        ),
      ),
  },
  mut(
    "other repo + disjoint numbered PR #99",
    {
      event: "review-round",
      repo: "other",
      ref: "github.com/o/other#99",
      run_id: "r-other-99",
      round: 1,
      outcome: "findings",
    },
    true,
  ),
];

const SAME_REPO_DISJOINT_PR = mut(
  "same repo + disjoint numbered PR #99",
  {
    event: "review-round",
    repo: "r",
    ref: "github.com/o/r#99",
    run_id: "r-same-99",
    round: 1,
    outcome: "findings",
  },
  true,
);

const forgeTarget: TargetAxis = {
  name: "forge PR (github.com/o/r#12)",
  spec: { name: "forge", ledger: lines(receipt(), ...rounds(2)), env: handedOff },
  args: flags(),
  mutations: [
    ...DISJOINT_MUTATIONS,
    SAME_REPO_DISJOINT_PR,
    mut(
      "other repo with same #12 (cross-repo ref_shadow)",
      round({ repo: "other", ref: "#12", run_id: "r-shadow", ref_identity: undefined }),
    ),
    mut(
      "same PR 3rd review-round hitting cap",
      round({ ref: cleanRef(prRef), run_id: "r-cap3", round: 3, outcome: "findings" }),
    ),
    mut("same selection run_id in another repo (moved/duplicate select)", {
      event: "select",
      repo: "other",
      ref: "#99",
      run_id: "sel-1",
      worker_run: "run-other",
      exact_run: true,
    }),
    mut("row with resolves referencing target worker_run", {
      event: "review-round",
      repo: "other",
      ref: "#99",
      run_id: "r-res",
      resolves: ["run-1"],
    }),
    mut("row with parent_row_id / amendment_of", {
      event: "select",
      repo: "other",
      ref: "#99",
      run_id: "r-amend",
      amendment_of: "deadbeef",
      parent_row_id: "p-1",
    }),
    mut("ref with percent escape %2312", {
      event: "review-round",
      repo: "other",
      ref: "%2312",
      run_id: "r-pct",
    }),
    mut("same repo select without ref", { event: "select", repo: "r", run_id: "sel-other" }),
    mut("same repo row with local ref", {
      event: "implementation",
      repo: "r",
      ref: "12-fix",
      run_id: "r-loc",
      ref_identity: localId("12-fix"),
    }),
    mut("same PR 64-char truncated prefix collision", {
      event: "review-round",
      repo: "other",
      ref: `${cleanRef(prRef)}-${"a".repeat(60)}`,
      run_id: "r-trunc",
    }),
    {
      name: "concurrent edit of AGENTS.md policy (max_rounds lowered to 2)",
      apply: (box) =>
        writeFileSync(
          join(box.work, "AGENTS.md"),
          '## Orchestration\n\n- Repo-name: r\n- Review-options: {"max_rounds":2}\n',
        ),
    },
    {
      name: "concurrent edit of assets.yaml (max_rounds lowered to 2)",
      apply: (box) =>
        writeFileSync(
          join(box.home, "assets.yaml"),
          assets.replace("never", "never\n  review:\n    max_rounds: 2"),
        ),
    },
    {
      name: "concurrent unrelated commit on checkout HEAD (disjoint)",
      disjoint: true,
      apply: (box) => box.repo.commit("extra.txt", "changed"),
    },
    {
      name: "concurrent write of gates.json dispatch-check hold",
      apply: (box) =>
        writeFileSync(
          join(box.home, "ledger.jsonl.gates.json"),
          JSON.stringify({
            [`dispatch-check:r/${prRef}`]: {
              gate: "dispatch-check",
              ref: `r/${prRef}`,
              reason: "settings-mismatch",
              inputs: "0".repeat(64),
              grants: {},
              retry_after: null,
              followups: [],
            },
          }),
        ),
    },
  ],
};

const localNonNumericTarget: TargetAxis = {
  name: "local non-numeric ref (feat-x)",
  spec: {
    name: "local-feat-x",
    ledger: lines(receipt({ ref: "feat-x", ref_identity: localId("feat-x") })),
    env: handedOff,
  },
  args: flags({ "--ref": "feat-x" }),
  mutations: [
    ...DISJOINT_MUTATIONS,
    {
      name: "other repo with same local ref feat-x",
      apply: appendRow({
        event: "review-round",
        ts: NOW,
        repo: "other",
        ref: "feat-x",
        run_id: "r-other-fx",
        ref_identity: localId("feat-x", "other"),
      }),
    },
    {
      name: "other repo with substring local ref feat-x2",
      apply: appendRow({
        event: "review-round",
        ts: NOW,
        repo: "other",
        ref: "feat-x2",
        run_id: "r-other-fx2",
        ref_identity: localId("feat-x2", "other"),
      }),
    },
    {
      name: "same repo numbered PR #99 invalidates local target",
      apply: appendRow({
        event: "review-round",
        ts: NOW,
        repo: "r",
        ref: "#99",
        run_id: "r-same-num",
      }),
    },
  ],
};

const localDigitTarget: TargetAxis = {
  name: "local ref with digit (feat-x2)",
  spec: {
    name: "local-feat-x2",
    ledger: lines(receipt({ ref: "feat-x2", ref_identity: localId("feat-x2") })),
    env: handedOff,
  },
  args: flags({ "--ref": "feat-x2" }),
  mutations: [
    ...DISJOINT_MUTATIONS,
    {
      name: "other repo with same local ref feat-x2",
      apply: appendRow({
        event: "review-round",
        ts: NOW,
        repo: "other",
        ref: "feat-x2",
        run_id: "r-fx2",
        ref_identity: localId("feat-x2", "other"),
      }),
    },
  ],
};

const linkedIssueTarget: TargetAxis = {
  name: "PR with linked_issues",
  spec: {
    name: "linked-issues",
    ledger: lines(receipt({ linked_issues: ["github.com/o/tracker#77"] })),
    env: handedOff,
  },
  args: flags(),
  mutations: [
    ...DISJOINT_MUTATIONS,
    {
      name: "other repo row naming linked issue #77",
      apply: appendRow({
        event: "review-round",
        ts: NOW,
        repo: "tracker",
        ref: "github.com/o/tracker#77",
        run_id: "r-issue77",
      }),
    },
  ],
};

const aliasedRepoTarget: TargetAxis = {
  name: "repo with repo_aliases (old -> r)",
  spec: {
    name: "repo-aliases",
    ledger: lines(receipt()),
    files: {
      "assets.yaml": assets.replace("never", "never\n  ledger:\n    repo_aliases:\n      old: r"),
    },
    env: handedOff,
  },
  args: flags(),
  mutations: [
    ...DISJOINT_MUTATIONS,
    {
      name: "retro event under aliased repo name old",
      apply: appendRow({ event: "retro", ts: NOW, repo: "old" }),
    },
    {
      name: "aliased repo select without ref",
      apply: appendRow({ event: "select", ts: NOW, repo: "old", run_id: "sel-old" }),
    },
  ],
};

const legacyItemRefsTarget: TargetAxis = {
  name: "assets with review.legacy_item_refs (fail-closed tail)",
  spec: {
    name: "legacy-item-refs",
    ledger: lines(receipt()),
    files: {
      "assets.yaml": assets.replace(
        "never",
        "never\n  review:\n    legacy_item_refs:\n      - github.com/o/r#12",
      ),
    },
    env: handedOff,
  },
  args: flags(),
  mutations: [
    {
      name: "even disjoint usage triggers fail-closed reload when legacy_item_refs active",
      apply: appendRow({ event: "usage", ts: NOW, tokens: 1 }),
    },
  ],
};

const preLockFailClosedTargets: readonly TargetAxis[] = [
  {
    name: "shorthand ref (#12, exact_shorthand)",
    spec: {
      name: "shorthand-12",
      ledger: lines(receipt({ ref: "#12", exact_shorthand: true, ref_identity: undefined })),
      env: handedOff,
    },
    args: flags({ "--ref": "#12" }),
    preLockExit: true,
    mutations: [NOISE_MUTATION],
  },
  {
    name: "slash local ref (feat/x)",
    spec: {
      name: "local-slash",
      ledger: lines(receipt({ ref: "feat-x", ref_identity: localId("feat/x") })),
      env: handedOff,
    },
    args: flags({ "--ref": "feat/x" }),
    preLockExit: true,
    mutations: [NOISE_MUTATION],
  },
  {
    name: "checkout manual / mismatched repo",
    spec: {
      name: "manual-repo",
      repoName: "other-checkout",
      ledger: lines(receipt()),
      env: handedOff,
    },
    args: flags(),
    preLockExit: true,
    mutations: [NOISE_MUTATION],
  },
  {
    name: "assets with review.repo_transfers",
    spec: {
      name: "repo-transfers",
      ledger: lines(receipt()),
      files: {
        "assets.yaml": assets.replace(
          "never",
          "never\n  review:\n    repo_transfers:\n      github.com/o/old: github.com/o/r",
        ),
      },
      env: handedOff,
    },
    args: flags(),
    preLockExit: true,
    mutations: [NOISE_MUTATION],
  },
  {
    name: "snapshot with prior malformed line (F3)",
    spec: { name: "malformed-f3", ledger: `{"event":\n${lines(receipt())}`, env: handedOff },
    args: flags(),
    preLockExit: true,
    mutations: [NOISE_MUTATION],
  },
];

const allTargets: readonly TargetAxis[] = [
  forgeTarget,
  localNonNumericTarget,
  localDigitTarget,
  linkedIssueTarget,
  aliasedRepoTarget,
  legacyItemRefsTarget,
  ...preLockFailClosedTargets,
];

for (const target of allTargets) {
  for (const mutation of target.mutations) {
    await test(`§6.1 differential: [${target.name}] x [${mutation.name}]`, () => {
      const base = realpathSync(mkdtempSync(join(tmpdir(), "dispatch-e3-diff-")));
      try {
        mkdirSync(join(base, "fast"));
        mkdirSync(join(base, "fresh"));
        const fastBox = sandbox(target.spec, join(base, "fast"));
        const freshBox = sandbox(target.spec, join(base, "fresh"));
        // Fresh sees S1 from the start; fast sees S0 outside lock, then Δ right before lock.
        mutation.apply(freshBox);
        const hookState = { reloads: 0, readsInsideLock: 0, injected: false };
        const fast = runDispatchCheck(
          target.args,
          {
            cwd: fastBox.cwd,
            assetsPath: fastBox.env.AGENT_ORCHESTRATION_ASSETS,
            repoRoot: fastBox.work,
            env: fastBox.env,
          },
          {
            beforeLock: () => {
              if (hookState.injected) return;
              hookState.injected = true;
              mutation.apply(fastBox);
            },
            onReload: () => {
              hookState.reloads++;
            },
            onLedgerRead: (insideLock) => {
              if (insideLock) hookState.readsInsideLock++;
            },
          },
        );
        // If fast exited/deferred before reaching the lock, apply Δ so both sandboxes hold S1.
        if (!hookState.injected) mutation.apply(fastBox);
        const fresh = runDispatchCheck(target.args, {
          cwd: freshBox.cwd,
          assetsPath: freshBox.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: freshBox.work,
          env: freshBox.env,
        });

        assert.equal(
          hookState.readsInsideLock,
          0,
          "no full ledger read inside reviews.lock.sqlite",
        );
        assert.equal(
          fast.status,
          fresh.status,
          `fast=${JSON.stringify(fast)} fresh=${JSON.stringify(fresh)}`,
        );
        if (fast.status === "handled" && fresh.status === "handled") {
          assert.equal(fast.exitCode, fresh.exitCode);
          assert.equal(fast.stdout, fresh.stdout);
          assert.equal(fast.stderr, fresh.stderr);
          assert.deepEqual(fastBox.state(), freshBox.state());
        } else {
          // Both deferred: verify both left S1 untouched and Python produces identical output on both.
          const pyFast = fastBox.python(target.args);
          const pyFresh = freshBox.python(target.args);
          assert.equal(pyFast.status, pyFresh.status);
          assert.equal(pyFast.stdout, pyFresh.stdout);
          assert.equal(pyFast.stderr, pyFresh.stderr);
          assert.deepEqual(fastBox.state(), freshBox.state());
        }

        if (target.preLockExit !== true) {
          if (mutation.disjoint === true) {
            assert.equal(hookState.reloads, 0, "disjoint write must have reload_count === 0");
          } else {
            assert.ok(hookState.reloads >= 1, "relevant/fail-closed mutation must trigger reload");
          }
        }
      } finally {
        rmSync(base, { recursive: true, force: true });
      }
    });
  }
}
