import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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

function pull({ commit, git }: Checkout): { base: string; head: string } {
  commit("note.txt", "x");
  git("update-ref", "refs/remotes/origin/main", "HEAD");
  git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  const base = git("rev-parse", "HEAD");
  commit("note.txt", "y");
  return { base, head: git("rev-parse", "HEAD") };
}

function shasOf(): { base: string; head: string } {
  const folder = mkdtempSync("/tmp/dispatch-nofalse-");
  const env = {
    PATH: process.env.PATH,
    HOME: folder,
    GIT_AUTHOR_DATE: NOW,
    GIT_COMMITTER_DATE: NOW,
  };
  const git = (...args: string[]): string => {
    const author = ["-c", "user.name=t", "-c", "user.email=t@example.com"];
    return spawnSync("git", ["-C", folder, ...author, ...args], {
      env,
      encoding: "utf8",
    }).stdout.trim();
  };
  git("init", "-q");
  const commit = (file: string, text: string): void => {
    writeFileSync(join(folder, file), text);
    git("add", file);
    git("commit", "-qm", "policy", "--allow-empty");
  };
  try {
    return pull({ work: folder, git, commit });
  } finally {
    rmSync(folder, { recursive: true, force: true });
  }
}

const range = shasOf();
const { base, head } = range;

const cap = (over: Fields = {}): Fields => ({
  event: "review-cap",
  repo: "r",
  ref: cleanRef(ref),
  decision: "final-review",
  ts: "2026-03-02T10:00:00+00:00",
  base,
  head,
  cycle: "c".repeat(32),
  ref_identity: identity,
  host_id: "h",
  skill_version: "1.0.0",
  idempotency_key: "1".repeat(32),
  ...over,
});

const finalReceipt = (over: Fields = {}): Fields =>
  receipt({ ...range, review_families: ["claude"], ...over });

const finalArgs = (over: Record<string, string | null> = {}): string[] => [
  ...flags({ "--base": base, "--head": head, ...over }),
  "--final-review",
];

const finalCase = (spec: Case): Case => ({
  prepare: (repo) => void pull(repo),
  args: finalArgs(),
  ...spec,
});

const heldGate = JSON.stringify({
  [`dispatch-check:r/${ref}`]: {
    gate: "dispatch-check",
    ref: `r/${ref}`,
    reason: "settings-mismatch",
    inputs: "0".repeat(64),
    grants: {},
    retry_after: null,
    followups: [],
  },
});

const matrix: Case[] = [
  {
    name: "resumed provider reconfiguration",
    args: [...flags({ "--provider": "codex" }), "--resumed"],
  },
  {
    name: "resumed model reconfiguration",
    args: [...flags({ "--model": "gpt-6-2-sol" }), "--resumed"],
  },
  {
    name: "resumed effort edit",
    args: [...flags({ "--effort": "low", "--assets": "../home/assets.yaml" }), "--resumed"],
  },
  { name: "provider mismatch", args: flags({ "--provider": "codex" }) },
  { name: "model mismatch", args: flags({ "--model": "gpt-6-2-sol" }) },
  {
    name: "effort mismatch",
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
  },
  { name: "service_tier mismatch", args: flags({ "--service-tier": "fast" }) },
  { name: "stale receipt", ledger: lines(receipt({ ts: "2026-02-28T11:00:00+00:00" })) },
  { name: "missing receipt", args: flags({ "--selection": "sel-missing" }) },
  {
    name: "already-bound receipt",
    ledger: lines(receipt(), {
      event: "select",
      ts: "2026-03-02T11:30:00+00:00",
      repo: "r",
      ref: cleanRef(ref),
      run_id: "sel-1",
      worker_run: "run-0",
      role: "reviewer",
      ref_identity: identity,
    }),
  },
  { name: "different ref", args: flags({ "--ref": "github.com/o/r#99" }) },
  {
    name: "different repo (shorthand receipt)",
    args: flags({ "--ref": "#12" }),
    ledger: lines(receipt({ repo: "other", ref: "#12", exact_shorthand: true })),
  },
  {
    name: "held gate index with mismatch",
    args: flags({ "--effort": "low", "--assets": "../home/assets.yaml" }),
    files: { "ledger.jsonl.gates.json": heldGate },
  },
  {
    name: "PR at cap",
    ledger: lines(receipt(), ...rounds(3)),
  },
  {
    name: "retro lock conflict with expired dispatch reservation",
    ledger: lines(receipt({ role: "implementer" }), {
      event: "dispatch",
      ts: "2026-03-01T08:00:00+00:00",
      expires_at: "2026-03-01T10:00:00+00:00",
      repo: "r",
      ref: cleanRef(ref),
      reservation_state: "reserved",
      signature: "friction:skill:conflict",
      claim: "claim-1",
    }),
  },
  {
    name: "retro lock conflict with dispatch-hold",
    ledger: lines(receipt({ role: "implementer" }), {
      event: "dispatch-hold",
      ts: "2026-03-02T10:00:00+00:00",
      repo: "r",
      ref: cleanRef(ref),
      signature: "friction:skill:conflict",
    }),
  },
  finalCase({
    name: "final-review receipt range conflict",
    ledger: lines(finalReceipt({ head: "d".repeat(40) }), ...rounds(3), cap()),
  }),
  finalCase({
    name: "final-review cap pinned range conflict",
    ledger: lines(finalReceipt(), ...rounds(3), cap({ head: "d".repeat(40) })),
  }),
  finalCase({
    name: "final-review slot already bound",
    ledger: lines(finalReceipt(), ...rounds(3), cap({ worker_run: "run-9" })),
  }),
  finalCase({
    name: "final-review close-and-redesign decision",
    ledger: lines(finalReceipt(), ...rounds(3), cap({ decision: "close-and-redesign" })),
  }),
  finalCase({
    name: "final-review missing review-cap decision",
    ledger: lines(finalReceipt(), ...rounds(3)),
  }),
  finalCase({
    name: "final-review round already used cap_decision",
    ledger: lines(
      finalReceipt(),
      round({
        ref: cleanRef(ref),
        run_id: "run-00",
        round: 1,
        outcome: "findings",
        cap_decision: "land",
      }),
      cap({ worker_run: "run-00" }),
    ),
  }),
  finalCase({
    name: "final-review worker turn already used by round",
    ledger: lines(finalReceipt(), ...rounds(3), cap()),
    args: finalArgs({ "--worker-run": "run-00" }),
  }),
];

for (const spec of matrix) {
  await test(`no false pass: ${spec.name}`, () => {
    const folder = realpathSync(mkdtempSync("/tmp/dispatch-nofalse-run-"));
    try {
      const [engine, oracle] = ["a", "b"].map((name) => {
        mkdirSync(join(folder, name));
        return sandbox(spec, join(folder, name));
      });
      assert.ok(engine !== undefined && oracle !== undefined);
      const args = spec.args ?? flags();
      const expected = oracle.python(args);
      assert.notEqual(
        expected.status,
        0,
        `expected Python refusal/hold for ${spec.name}, got exit 0: ${expected.stdout}`,
      );
      assert.equal(expected.stdout.includes("dispatch-check: ok"), false, expected.stdout);
      const before = engine.state();
      const actual = guardDefer(["dispatch-check", ...args], () =>
        runDispatchCheck(args, {
          cwd: engine.cwd,
          assetsPath: engine.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: engine.work,
          env: engine.env,
        }),
      );
      if (actual.status === "defer") {
        assert.deepEqual(engine.state(), before, "deferred refusal/hold must write nothing");
        return;
      }
      assert.notEqual(actual.exitCode, 0, `engine false pass on ${spec.name}: ${actual.stdout}`);
      assert.equal(actual.stdout.includes("dispatch-check: ok"), false, actual.stdout);
      assert.equal(actual.exitCode, expected.status);
      assert.equal(actual.stdout, expected.stdout);
      assert.equal(actual.stderr, expected.stderr);
      assert.deepEqual(engine.state(), oracle.state());
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });
}

await test("a malformed held gate index defers without writing", () => {
  for (const spec of [
    {
      name: "malformed held gate index",
      files: { "ledger.jsonl.gates.json": heldGate.slice(0, -1) },
    },
  ]) {
    const folder = realpathSync(mkdtempSync("/tmp/dispatch-nofalse-defer-"));
    try {
      const box = sandbox(spec, folder);
      const before = box.state();
      const args = flags();
      const actual = guardDefer(["dispatch-check", ...args], () =>
        runDispatchCheck(args, {
          cwd: box.cwd,
          assetsPath: box.env.AGENT_ORCHESTRATION_ASSETS,
          repoRoot: box.work,
          env: box.env,
        }),
      );
      assert.equal(actual.status, "defer", `${spec.name}: ${JSON.stringify(actual)}`);
      assert.deepEqual(box.state(), before);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
});
