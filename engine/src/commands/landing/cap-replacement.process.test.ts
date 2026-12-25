// Process tests for #1894 Case 13 mixed-reader compatibility against real Python
// (`orch_review_cap.py` standard path and `orch_review_correction.py` `cap_v1` path),
// plus end-to-end replacement convergence using temp HOME and TMPDIR=/dev/shm.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { runGit, spawnExec } from "../../core/entry.ts";
import {
  claimReplacementLocked,
  evaluateReplacementLanding,
  planReplacementDispatch,
  planReplacementRound,
  projectCapSlot,
} from "./cap-replacement.ts";

const REPO_ROOT = resolve(import.meta.dirname, "../../../..");
const SCRIPTS_DIR = join(REPO_ROOT, "skills/agent-orchestration/scripts");

const FAMILIES: Record<string, string> = {
  "gpt-5": "openai",
  "gpt-5-mini": "openai",
  "gemini-2.5-pro": "google",
};
const resolveFamily = (model: unknown): string | undefined =>
  typeof model === "string" ? FAMILIES[model] : undefined;

function makeFixtureRepo(): {
  root: string;
  home: string;
  repoDir: string;
  base: string;
  head: string;
} {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ao-cap-rep-"));
  const home = join(root, "home");
  const repoDir = join(root, "repo");
  const env: Record<string, string> = {
    PATH: process.env.PATH ?? "/usr/bin:/bin",
    HOME: home,
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_AUTHOR_NAME: "Test",
    GIT_AUTHOR_EMAIL: "test@example.com",
    GIT_COMMITTER_NAME: "Test",
    GIT_COMMITTER_EMAIL: "test@example.com",
  };
  assert.equal(
    runGit(spawnExec, ["init", "-q", "-b", "main", repoDir], { cwd: root, env }).code,
    0,
  );
  const gitOpts = { cwd: repoDir, env };
  const id = ["-c", "user.name=Test", "-c", "user.email=test@example.com"];
  writeFileSync(join(repoDir, "a.txt"), "base\n", "utf8");
  assert.equal(runGit(spawnExec, ["add", "a.txt"], gitOpts).code, 0);
  assert.equal(runGit(spawnExec, [...id, "commit", "-qm", "base"], gitOpts).code, 0);
  const base = runGit(spawnExec, ["rev-parse", "HEAD"], gitOpts).stdout.trim();
  writeFileSync(join(repoDir, "a.txt"), "pr\n", "utf8");
  assert.equal(runGit(spawnExec, [...id, "commit", "-qam", "pr"], gitOpts).code, 0);
  const head = runGit(spawnExec, ["rev-parse", "HEAD"], gitOpts).stdout.trim();
  return { root, home, repoDir, base, head };
}

void test("Case 13 mixed reader: Python standard cap path and cap_v1 handle replaces_worker_run safely without crashing or falsely approving", () => {
  const fx = makeFixtureRepo();
  try {
    const { root, home, repoDir, base, head } = fx;
    const baseCap = {
      event: "review-cap",
      repo: "org/example",
      ref: "PR-42",
      decision: "final-review",
      cycle: "cycle-1",
      base,
      head,
      selection: "sel-same-1",
      worker_run: "run-same-1",
      exact_run: true,
      ts: "2026-12-24T00:00:00Z",
    };
    const sameRound = {
      event: "review-round",
      repo: "org/example",
      ref: "PR-42",
      base,
      head,
      dirty: false,
      role: "reviewer",
      provider: "openai",
      effort: "high",
      model: "gpt-5-mini",
      implementer: "gpt-5",
      run_id: "run-same-1",
      result: "clean",
      cap_decision: "land",
      ts: "2026-12-24T00:05:00Z",
    };
    const ledgerCaps: Record<string, unknown>[] = [baseCap];
    const ledgerRounds: Record<string, unknown>[] = [sameRound];

    // Emit replacement row via TS engine (rollout enabled explicitly for mixed-reader probe)
    const claimed = claimReplacementLocked(
      {
        base,
        head,
        obligationOpen: true,
        claim: {
          selection: "sel-cross-1",
          workerRun: "run-cross-1",
          reviewerModel: "gemini-2.5-pro",
          implementerModel: "gpt-5",
          now: "2026-12-24T01:00:00Z",
        },
        ctx: {
          a: {},
          root: repoDir,
          repo: "org/example",
          ref: "PR-42",
          resolveFamily,
          emitReplacement: true,
        },
      },
      {
        lock: (work) => work(),
        readHistory: () => ({ caps: ledgerCaps, rounds: ledgerRounds }),
        append: (row) => {
          ledgerCaps.push(row);
        },
      },
    );
    assert.equal(claimed.kind, "bound");
    assert.equal(claimed.row?.replaces_worker_run, "run-same-1");

    // 1. Standard review-cap path in Python: takes caps[-1], ignores replaces_worker_run, holds (final={})
    const stdLedger = join(root, "std.jsonl");
    writeFileSync(
      stdLedger,
      [...ledgerRounds, ...ledgerCaps].map((r) => JSON.stringify(r)).join("\n") + "\n",
      "utf8",
    );
    const pyProbe = `
import json, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import orch_core as core
cap = core._sibling_module("orch_review_cap")
rounds, decision, final = cap.history(core, ${JSON.stringify(stdLedger)}, "org/example", "PR-42", {})
print(json.dumps({"worker_run": decision.get("worker_run"), "has_final": bool(final)}))
`;
    const stdRes = spawnSync("python3", ["-c", pyProbe], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: root },
      encoding: "utf8",
    });
    assert.equal(stdRes.status, 0, stdRes.stderr);
    const stdOut = JSON.parse(stdRes.stdout.trim()) as { worker_run: string; has_final: boolean };
    assert.equal(stdOut.worker_run, "run-cross-1");
    assert.equal(stdOut.has_final, false);

    // 2. cap_v1 path in Python: second distinct worker_run on same (base, head) raises CapRejected -> hold
    const pyV1Probe = `
import json, sys
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import orch_core as core
rule = core._sibling_module("orch_gate_rule_budget")
c = rule.c
rng = c.CapRange(${JSON.stringify(base)}, ${JSON.stringify(head)})
w = c.CapSpendWitness("spend-1", rng, "p1", ${JSON.stringify(base)})
res = c.CapReservation("cycle-1", rng, c.CapCandidate.ORIGINAL)
ev = (
    c.CapEvidence(0, "0", c.CapIntent(c.CapEvent.RESERVE_NEW, res)),
    c.CapEvidence(1, "1", c.CapIntent(c.CapEvent.BIND, c.CapBinding(res, "sel-same-1", "run-same-1"))),
    c.CapEvidence(2, "2", c.CapIntent(c.CapEvent.REPLAY_BINDING, c.CapBinding(res, "sel-cross-1", "run-cross-1"))),
)
out = rule.fold_cap(w, ev)
print(json.dumps({"rejected": isinstance(out, c.CapRejected)}))
`;
    const v1Res = spawnSync("python3", ["-c", pyV1Probe], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: root },
      encoding: "utf8",
    });
    assert.equal(v1Res.status, 0, v1Res.stderr);
    const v1Out = JSON.parse(v1Res.stdout.trim()) as { rejected: boolean };
    assert.equal(v1Out.rejected, true);

    // 3. Completing cross-family round in TS engine transitions projection to satisfied & clears landing
    const pBound = projectCapSlot({
      caps: ledgerCaps,
      rounds: ledgerRounds,
      base,
      head,
      obligationOpen: true,
      resolveFamily,
    });
    const rec = planReplacementRound(
      pBound,
      {
        ...sameRound,
        run_id: "run-cross-1",
        model: "gemini-2.5-pro",
        provider: "google",
        cap_decision: undefined,
      },
      {
        a: {},
        root: repoDir,
        repo: "org/example",
        ref: "PR-42",
        resolveFamily,
        emitReplacement: true,
      },
    );
    assert.equal(rec.kind, "recorded");
    const pDone = projectCapSlot({
      caps: ledgerCaps,
      rounds: [...ledgerRounds, rec.row],
      base,
      head,
      obligationOpen: true,
      resolveFamily,
    });
    assert.equal(
      evaluateReplacementLanding(pDone, {
        a: {},
        root: repoDir,
        repo: "org/example",
        ref: "PR-42",
        resolveFamily,
      }).kind,
      "allow",
    );
  } finally {
    rmSync(fx.root, { recursive: true, force: true });
  }
});

void test("R2 F1 counterexample: orch.py dispatch-check rejects ambiguous --repo and parses active-binding --repo-name", () => {
  const root = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ao-cap-r2f1-"));
  const home = join(root, "home");
  try {
    const [b, h] = ["1".repeat(40), "a".repeat(40)];
    const caps = [
      {
        event: "review-cap",
        repo: "org/example",
        ref: "PR-42",
        decision: "final-review",
        cycle: "c1",
        base: b,
        head: h,
        selection: "sel-same-1",
        worker_run: "run-same-1",
        ts: "2026-12-24T00:00:00Z",
      },
      {
        event: "review-cap",
        repo: "org/example",
        ref: "PR-42",
        decision: "final-review",
        cycle: "c1",
        base: b,
        head: h,
        selection: "sel-cross-1",
        worker_run: "run-cross-1",
        replaces_worker_run: "run-same-1",
        ts: "2026-12-24T01:00:00Z",
      },
    ];
    const pLive = projectCapSlot({
      caps,
      rounds: [],
      base: b,
      head: h,
      obligationOpen: true,
      resolveFamily,
      workerStatus: () => "live",
    });
    const active = planReplacementDispatch(
      pLive,
      {
        selection: "sel-3",
        workerRun: "run-3",
        reviewerModel: "gemini-2.5-pro",
        implementerModel: "gpt-5",
        now: "2026-12-24T02:00:00Z",
      },
      {
        a: { ledger: join(root, "ledger.jsonl") },
        root,
        repo: "org/example",
        ref: "PR-42",
        resolveFamily,
        emitReplacement: true,
      },
    );
    assert.equal(active.kind, "rejected");
    assert.equal(active.code, "active-binding");

    // Verify against real Python orch.py parser: emitted command parses cleanly (--repo-name), while --repo is rejected as ambiguous
    const pyCheck = `
import io, json, shlex, sys
from contextlib import redirect_stderr
sys.path.insert(0, ${JSON.stringify(SCRIPTS_DIR)})
import orch
parser = orch.build_parser()
good_argv = shlex.split(${JSON.stringify(active.nextCommand)})[1:]
bad_argv = ["--repo" if tok == "--repo-name" else tok for tok in good_argv]
parsed = parser.parse_args(good_argv)
err = io.StringIO()
bad_ok = True
try:
    with redirect_stderr(err):
        parser.parse_args(bad_argv)
except SystemExit:
    bad_ok = False
print(json.dumps({"cmd": parsed.cmd, "repo": parsed.repo, "bad_ok": bad_ok, "err": err.getvalue()}))
`;
    const res = spawnSync("python3", ["-c", pyCheck], {
      cwd: REPO_ROOT,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, TMPDIR: root },
      encoding: "utf8",
    });
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout.trim()) as {
      cmd: string;
      repo: string;
      bad_ok: boolean;
      err: string;
    };
    assert.equal(out.cmd, "dispatch-check");
    assert.equal(out.repo, "org/example");
    assert.equal(out.bad_ok, false);
    assert.ok(out.err.includes("--repo-dir") && out.err.includes("--repo-name"), out.err);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
