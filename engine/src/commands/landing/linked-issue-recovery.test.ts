import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";

import { parseYaml, type Exec, type ExecOutcome, type YamlMap } from "../../core/entry.ts";
import { ledgerEntries } from "../review/entry.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import {
  checkedReviews,
  decideReviews,
  landOneCall,
  revalidateLedgerDecision,
  reviewEvidenceWithCap,
} from "./entry-p8.ts";
import { approvedLinkedIssueRecheck, evidenceLinkedIssueGuard } from "./linked-issue-check.ts";
import { nodeCompositorPorts } from "./node-compositor.ts";

const [SHA_A, SHA_B] = ["a", "b"].map((c) => c.repeat(40)) as [string, string];
const [REPO, PR, ISSUE] = [
  "github.com/org/demo",
  "github.com/org/demo#42",
  "github.com/org/demo#8",
];
const EMPTY_ASSETS = parseYaml("") as YamlMap;
const ok = (stdout = ""): ExecOutcome => ({
  kind: "exit",
  status: 0,
  stdout: Buffer.from(stdout),
  stderr: Buffer.alloc(0),
});
const fail = (status = 1, stderr = ""): ExecOutcome => ({
  kind: "exit",
  status,
  stdout: Buffer.alloc(0),
  stderr: Buffer.from(stderr),
});

function withTmp(run: (dir: string) => void): void {
  const dir = mkdtempSync(`${tmpdir()}/linked-recovery-`);
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function provenIdentity(target: string) {
  const [repo = "", item_id = ""] = target.split("#");
  const slash = repo.indexOf("/");
  const [authority, repo_path] = [repo.slice(0, slash), repo.slice(slash + 1)];
  return { version: 1, kind: "pr", authority, repo_path, item_id, proof: { fetch: repo } };
}

function makeGit(dir: string): Exec {
  return (req) => {
    const has = (x: string) => req.args.includes(x);
    if (has("--is-inside-work-tree")) return ok("true\n");
    if (has("--show-toplevel")) return ok(`${dir}\n`);
    if (has("cat-file")) return ok("commit\n");
    if (has("rev-parse") && has("--verify")) {
      const arg = req.args.at(-1) ?? "";
      if (arg.startsWith(SHA_A)) return ok(`${SHA_A}\n`);
      if (arg.startsWith(SHA_B)) return ok(`${SHA_B}\n`);
    }
    return fail(1);
  };
}

function makeScenario(
  dir: string,
  rows: readonly Record<string, unknown>[],
  opts: {
    readonly adapter?: string;
    readonly forgeState?: string;
    readonly maxRounds?: number;
  } = {},
) {
  const ledgerPath = `${dir}/ledger.jsonl`;
  writeFileSync(ledgerPath, rows.map((r) => JSON.stringify(r)).join("\n") + "\n");
  const out: string[] = [];
  const exec = makeGit(dir);
  const env: Parameters<typeof nodeCompositorPorts>[0] = {
    cwd: dir,
    env: { HOME: dir, AO_HOST_ID: "host-r1" },
    out: (l) => void out.push(l),
    clock: { monotonic: () => 100 },
    sleep: () => undefined,
    probe: () => "runs",
    plain: () => true,
    exec,
  };
  const ports = nodeCompositorPorts(env);
  const holds: Array<{ r: string; act: string | null | undefined; rec: boolean | undefined }> = [];
  const gate = {
    lastReason: null as string | null,
    landingDecision: null,
    protocolReminder: null,
    deferReminder: () => undefined,
    hold: (r: string, act?: string | null, rec?: boolean, em?: (l: string) => void) => {
      holds.push({ r, act, rec });
      gate.lastReason = r;
      if (act !== undefined && act !== null && act !== "")
        (em ?? ((l) => void out.push(l)))(`action: ${act}`);
      return 3;
    },
    recordPassed: () => undefined,
  };
  const a: Record<string, unknown> = {
    operation: "merge",
    target: PR,
    ref: PR,
    risk: "low",
    base: SHA_A,
    head: SHA_B,
    ledger: ledgerPath,
    ...(opts.adapter !== undefined ? { adapter: opts.adapter } : { adapter: "github" }),
    ...(opts.forgeState !== undefined ? { forge_state: opts.forgeState } : {}),
  };
  const item = { repo: REPO, itemId: "42" };
  const prepared = {
    item,
    state: {
      repo: REPO,
      target: PR,
      base: SHA_A,
      base_ref: "main",
      head: SHA_B,
      linked_issues: [ISSUE],
    },
  };
  const pre = {
    repoDir: dir,
    assetsPath: `${dir}/assets.yaml`,
    catalogPath: "",
    ledgerPath,
    gate,
    replay: { ...a },
    clearing: false,
    item,
    prepared,
    landingPreflight: null,
    decidedAssets: { decided: "", read: () => "" },
    assets: EMPTY_ASSETS,
    grants: new Map(),
    gateInputs: {},
    li: {
      targetTip: null,
      localTip: null,
      localRemote: null,
      target: { kind: "branch" },
      missingPrHead: false,
    },
    owners: [],
  };
  const lp = {
    repo: "demo",
    ref: PR,
    names: new Set(["demo"]),
    trustedNames: new Set(["demo"]),
    aliases: new Map<string, string>(),
    fixedRepo: false,
    queue: false,
    signal: "none",
    required: false,
    highRisk: false,
    approvalAssets: EMPTY_ASSETS,
    options: { max_rounds: opts.maxRounds ?? 3 },
    now: { ms: Date.parse("2026-12-25T10:00:00Z"), offsetMinutes: 0 },
    legacyItem: null,
  };
  const pol = { assets: EMPTY_ASSETS, repo: "demo", ledgerPath, lp, parsed: {} };
  const entries = ledgerEntries(ledgerPath, { strict: false });
  return {
    ports,
    ctx: [a, pre, pol] as unknown as Parameters<typeof reviewEvidenceWithCap>[0],
    entries,
    holds,
    out,
    ledgerPath,
    gate,
    lp,
  };
}

const implementation = {
  event: "implementation",
  repo: "demo",
  ref: ISSUE,
  base: SHA_A,
  head: SHA_B,
  dirty: false,
  ref_identity: provenIdentity(ISSUE),
};
const round = {
  ...implementation,
  event: "review-round",
  result: "clean",
  run_id: "issue-round",
};
const close = {
  event: "review-cap",
  repo: "demo",
  ref: ISSUE,
  decision: "close-and-redesign",
  ts: "2026-12-25T10:00:00Z",
};
const prRound = { ...round, ref: PR, run_id: "pr-round", ref_identity: provenIdentity(PR) };

void test("linked close-and-redesign stops before the PR cap and emits once after a silent probe", () => {
  withTmp((dir) => {
    const s = makeScenario(dir, [implementation, round, close, prRound]);
    const [a, pre, pol] = s.ctx;
    const probe = { ...pre, gate: { ...pre.gate, hold: () => 3 } };
    assert.deepEqual(
      s.ports.linkedRecovery?.([{ ...a }, probe, pol], s.entries, () => undefined),
      [3, null, null],
    );
    assert.equal(s.out.length, 0);
    assert.equal(s.holds.length, 0);
    const result = reviewEvidenceWithCap(
      s.ctx,
      {
        ...s.ports,
        readReviewEntries: () => s.entries,
        protocolReminder: () => () => null,
        capLandingRecovery: () => assert.fail("PR cap ran after the linked issue stopped landing"),
      },
      s.ports.out,
    );
    assert.deepEqual(result, [3, null, null]);
    assert.equal(s.lp.ref, PR);
    assert.equal(s.holds.length, 1);
    assert.equal(s.holds[0]?.r, "review-cap");
    assert.equal(s.out.length, 1);
    assert.ok(s.out[0]?.startsWith("action: hold landing;") === true);
  });
});

void test("a granted issue leaves the PR round budget and limit run independent", () => {
  withTmp((dir) => {
    const s = makeScenario(dir, [implementation, round, prRound], { maxRounds: 2 });
    const recover = s.ports.linkedRecovery;
    assert.ok(recover);
    assert.equal(recover(s.ctx, s.entries, s.ports.out), null);
    assert.equal(s.lp.ref, PR);
    const cap = s.ports.capLandingRecovery(s.ctx, s.entries, s.ports.out);
    assert.deepEqual(cap, { stopped: null, recovery: null, final: null });
    s.lp.options.max_rounds = 1;
    assert.equal(recover(s.ctx, s.entries, s.ports.out), null);
    assert.equal(s.ctx[0]["_limit_run"], undefined);
    assert.notEqual(s.ports.capLandingRecovery(s.ctx, s.entries, s.ports.out).recovery, null);
    assert.equal(s.ctx[0]["_limit_run"], "pr-round");
    assert.equal(s.holds.length, 0);
  });
});

void test("stale forge state or missing implementation excludes the issue cap", () => {
  withTmp((dir) => {
    for (const s of [
      makeScenario(dir, [implementation, round, close], { forgeState: "stale.json" }),
      makeScenario(dir, [round, close]),
    ]) {
      assert.equal(s.ports.linkedRecovery?.(s.ctx, s.entries, s.ports.out), null);
      assert.equal(s.holds.length, 0);
    }
  });
});

void test("possible blockers defer or hold without recording even without an implementation", () => {
  withTmp((dir) => {
    const blocker = { ...round, result: "findings", findings: ["blocking-finding"] };
    const s = makeScenario(dir, [blocker, close]);
    const before = readFileSync(s.ledgerPath, "utf8");
    const recover = () => s.ports.linkedRecovery?.(s.ctx, s.entries, s.ports.out);
    assert.throws(recover, { message: "linked-issue blocker" });
    assert.deepEqual(runWithoutPython(recover), [3, null, null]);
    assert.equal(s.holds.length, 1);
    const [hold] = s.holds;
    assert.ok(hold);
    assert.equal(hold.r, "review-identity");
    assert.equal(hold.rec, false);
    assert.equal(readFileSync(s.ledgerPath, "utf8"), before);
  });
});

void test("ledger revalidation preserves the initial granted edge when the issue review disappears", () => {
  withTmp((dir) => {
    const s = makeScenario(dir, [implementation, round]);
    const input = {
      a: s.ctx[0],
      prepared: s.ctx[1].prepared,
      repo: s.lp.repo,
      aliases: s.lp.aliases,
      ledgerPath: s.ledgerPath,
    };
    const initial = evidenceLinkedIssueGuard(input, () => s.entries, s.gate.hold);
    assert.ok(s.entries[0]);
    assert.ok(initial.isVerified(s.entries[0][1]));
    const entries = s.entries.slice(0, 1);
    const stop = revalidateLedgerDecision(s.ctx, {
      ...s.ports,
      admissionHold: () => null,
      readReviewEntries: () => entries,
      protocolReminder: () => () => null,
      reviewEvidence: () =>
        approvedLinkedIssueRecheck({ ...input, entries }, SHA_B, s.gate.hold) ?? 0,
    });
    assert.equal(stop?.lastReason, "review-identity");
    assert.equal(s.out.length, 1);
    assert.ok(s.out[0]?.includes("linked-issue edge failed recheck") === true);
  });
});

void test("checkedReviews and landOneCall capture linkedRecovery holds in emit buffer after protocolReminder", () => {
  withTmp((dir) => {
    const s = makeScenario(dir, [implementation, round, close, prRound]);
    const oneCallOut: string[] = [];
    const rc = landOneCall(
      s.ctx[0],
      { out: (l) => void oneCallOut.push(l), reviewFix: () => "fix" },
      (_ns, outerEmit) => {
        // Mirror makeLandingGate: gate default fallback writes to landOneCall's outerEmit.
        const rawHold = s.gate.hold;
        s.gate.hold = (r, act, rec, em) => rawHold(r, act, rec, em ?? outerEmit);
        return checkedReviews(s.gate, outerEmit, (bufEmit) =>
          decideReviews(
            s.ctx,
            {
              ...s.ports,
              out: outerEmit,
              readReviewEntries: () => s.entries,
              protocolReminder: () => () => "keep protocol reminder",
              capLandingRecovery: () => assert.fail("PR cap must not run"),
            },
            bufEmit,
          ),
        );
      },
    );
    assert.equal(rc, 3);
    assert.equal(oneCallOut.length, 2);
    const [first, second] = oneCallOut;
    assert.equal(first, "advisory: keep protocol reminder");
    assert.ok(second !== undefined && second.startsWith("held: "));
    assert.ok(!second.includes("advisory: keep protocol reminder"));
    assert.equal(s.out.length, 0);
  });
});

void test("revalidateLedgerDecision routes linkedRecovery cap and blocker holds to its own emit buffer", () => {
  withTmp((dir) => {
    const capScenario = makeScenario(dir, [implementation, round, close, prRound]);
    const capBuf: string[] = [];
    const capStop = revalidateLedgerDecision(
      capScenario.ctx,
      {
        ...capScenario.ports,
        admissionHold: () => null,
        readReviewEntries: () => capScenario.entries,
        protocolReminder: () => () => null,
        capLandingRecovery: () => assert.fail("PR cap must not run"),
      },
      (l) => void capBuf.push(l),
    );
    assert.equal(capStop?.lastReason, "review-cap");
    assert.deepEqual(capScenario.out, [], "must not bypass revalidateLedgerDecision buffer");
    assert.equal(capBuf.length, 1);
    assert.ok(capBuf[0]?.startsWith("action: hold landing;") === true);

    const blocker = { ...round, result: "findings", findings: ["blocking-finding"] };
    const blkScenario = makeScenario(dir, [blocker, close]);
    const blkBuf: string[] = [];
    const blkStop = runWithoutPython(() =>
      revalidateLedgerDecision(
        blkScenario.ctx,
        {
          ...blkScenario.ports,
          admissionHold: () => null,
          readReviewEntries: () => blkScenario.entries,
          protocolReminder: () => () => null,
          capLandingRecovery: () => assert.fail("PR cap must not run"),
        },
        (l) => void blkBuf.push(l),
      ),
    );
    assert.equal(blkStop?.lastReason, "review-identity");
    assert.deepEqual(blkScenario.out, [], "blocker hold must not bypass revalidation buffer");
    assert.equal(blkBuf.length, 1);
    assert.ok(blkBuf[0]?.includes("resolve blocking linked-issue findings") === true);
  });
});
