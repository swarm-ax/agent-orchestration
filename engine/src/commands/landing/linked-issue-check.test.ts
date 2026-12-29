import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";

import { parseYaml, type Exec, type ExecOutcome, type YamlMap } from "../../core/entry.ts";
import { ledgerEntries } from "../review/entry.ts";
import { runWithoutPython } from "../shared/standalone.ts";
import {
  nodeApprovedLanding,
  nodeCheckoutGit,
  nodeReviewApproval,
  nodeReviewEvidence,
  type GateLike,
  type PreSlice,
  type RC,
  type RevApp,
  type RevEv,
} from "./entry-p9b1.ts";
import {
  adaptLinkedIssueRows,
  evaluateLandingLinkedIssues,
  landingLiveSource,
  recheckLandingLinkedIssues,
} from "./linked-issue-check.ts";

const [SHA_A, SHA_B, SHA_C] = ["a", "b", "c"].map((c) => c.repeat(40)) as [string, string, string];
const [REPO, PR, ISSUE, ISSUE_ALT] = [
  "github.com/org/demo",
  "github.com/org/demo#42",
  "github.com/org/demo#8",
  "github.com/org/demo#9",
];
const OTHER_REPO_ISSUE = "github.com/org/other#8";
const EMPTY_ASSETS = parseYaml("") as YamlMap;

type LandingPolicy = RC["pol"]["lp"];
type Prepared = NonNullable<PreSlice["prepared"]>;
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
  const dir = mkdtempSync(join(tmpdir(), "linked-issue-check-"));
  try {
    run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function provenIdentity(target: string, kind: "pr" | "issue" = "pr") {
  const [repo = "", item_id = ""] = target.split("#");
  const slash = repo.indexOf("/");
  const [authority, repo_path] = [repo.slice(0, slash), repo.slice(slash + 1)];
  return { version: 1, kind, authority, repo_path, item_id, proof: { fetch: repo } };
}

const issueRow = (
  target: string,
  event: "implementation" | "review-round",
  extra: Record<string, unknown> = {},
): Record<string, unknown> => ({
  event,
  repo: "demo",
  ref: target,
  base: SHA_A,
  head: SHA_B,
  dirty: false,
  ...(event === "review-round" ? { result: "clean", run_id: "rev-issue-1" } : {}),
  ref_identity: provenIdentity(target, "pr"),
  ...extra,
});

const prCleanRow = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  ...issueRow(PR, "review-round", {
    run_id: "rev-pr-1",
    evidence: ["diff-ok"],
    ts: "2026-12-25T10:00:00Z",
    ...extra,
  }),
});

function makePrepared(
  linkedIssues: readonly string[] | undefined,
  overrides: Partial<Prepared["state"]> = {},
): Prepared {
  const target = overrides.target ?? PR;
  const [repo = REPO, itemId = "42"] = target.split("#");
  const linked = linkedIssues === undefined ? {} : { linked_issues: linkedIssues };
  const base = { repo, target, base: SHA_A, base_ref: "main", head: SHA_B };
  return { item: { repo, itemId }, state: { ...base, ...linked, ...overrides } };
}

function makeMockGit(dir: string): Exec {
  return (req) => {
    const has = (x: string) => req.args.includes(x);
    if (has("--is-inside-work-tree")) return ok("true\n");
    if (has("--show-toplevel")) return ok(`${dir}\n`);
    if (has("cat-file")) return ok("commit\n");
    if (has("rev-parse") && has("--verify")) {
      const arg = req.args.at(-1) ?? "";
      if (arg.startsWith(SHA_A)) return ok(`${SHA_A}\n`);
      if (arg.startsWith(SHA_B)) return ok(`${SHA_B}\n`);
      if (arg.startsWith(SHA_C)) return ok(`${SHA_C}\n`);
    }
    return fail(1);
  };
}

function makeRC(
  dir: string,
  ledgerPath: string,
  a: Record<string, unknown>,
  prepared: Prepared | null,
  policyOverrides: Partial<LandingPolicy> = {},
) {
  const exec = makeMockGit(dir);
  const lines: string[] = [];
  const env: RC["o"] = {
    cwd: dir,
    env: { HOME: dir, AO_HOST_ID: "host-li" },
    out: (l) => void lines.push(l),
    clock: { monotonic: () => 100 },
    sleep: () => undefined,
    probe: () => "runs",
    plain: () => true,
    exec,
  };
  const holds: Array<{ r: string; act: string | null | undefined; rec: boolean | undefined }> = [];
  const passed = { count: 0 };
  const gate: GateLike = {
    landingDecision: null,
    deferReminder: () => undefined,
    hold: (r, act, rec, em) => {
      holds.push({ r, act, rec });
      if (act !== undefined && act !== null && act !== "") em?.(`action: ${act}`);
      return 3;
    },
    recordPassed: () => void (passed.count += 1),
  };
  const lp = {
    repo: "demo",
    ref: PR,
    names: new Set(["demo"]),
    trustedNames: new Set(["demo"]),
    aliases: new Map(),
    fixedRepo: false,
    queue: false,
    signal: "none",
    required: false,
    highRisk: false,
    approvalAssets: EMPTY_ASSETS,
    options: { max_rounds: 3 },
    now: { ms: Date.parse("2026-12-25T10:00:00Z"), offsetMinutes: 0 },
    legacyItem: null,
    ...policyOverrides,
  } as unknown as LandingPolicy;
  const pre: PreSlice = {
    repoDir: dir,
    assetsPath: join(dir, "assets.yaml"),
    catalogPath: "",
    ledgerPath,
    gate,
    replay: { ...a },
    clearing: false,
    li: { targetTip: null, localTip: null, localRemote: null } as unknown as PreSlice["li"],
    prepared,
    landingPreflight: null,
    decidedAssets: { decided: "", read: () => "" },
    assets: EMPTY_ASSETS,
    grants: new Map(),
    gateInputs: {},
  };
  const rc: RC = {
    o: env,
    a,
    pre,
    pol: { ledgerPath, lp, parsed: {} },
    git: nodeCheckoutGit(env, dir),
    exec,
    recheck: { lock: (_dl, work) => work(), revision: () => null, refreshLocked: () => undefined },
    appendMC: () => undefined,
  };
  return { rc, holds, passed, out: [] as string[] };
}

function writeLedger(path: string, rows: readonly Record<string, unknown>[]): string {
  const text = rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length > 0 ? "\n" : "");
  writeFileSync(path, text);
  return text;
}

void test("landingLiveSource classifies forge_state as stale, github/adapter as live, else missing", () => {
  assert.deepEqual(landingLiveSource({ forge_state: "state.json", adapter: "github" }), {
    kind: "stale",
    raw: "forge_state",
  });
  assert.deepEqual(landingLiveSource({ adapter: "github" }), { kind: "live", source: "github" });
  assert.deepEqual(landingLiveSource({ adapter: "/bin/forge-adapter" }), {
    kind: "live",
    source: "adapter",
  });
  assert.deepEqual(landingLiveSource({ adapter: "" }), { kind: "missing" });
  assert.deepEqual(landingLiveSource({}), { kind: "missing" });
});

void test("evaluateLandingLinkedIssues grants unique live link+impl+clean review and denies every unverifiable case", () => {
  withTmp((dir) => {
    const ledger = join(dir, "ledger.jsonl");
    const policy = { repo: "demo", aliases: new Map<string, string>() };
    const implRow = issueRow(ISSUE, "implementation");
    const revRow = issueRow(ISSUE, "review-round", { run_id: "r-ok" });
    const goodRows = [implRow, revRow];
    writeLedger(ledger, goodRows);
    const entries = ledgerEntries(ledger, { strict: false });
    const baseArgs = { adapter: "github", target: PR, base: SHA_A, head: SHA_B };

    const granted = evaluateLandingLinkedIssues({
      a: baseArgs,
      prepared: makePrepared([ISSUE]),
      policy,
      entries,
    });
    assert.equal(granted.granted, true);
    assert.equal(granted.edge.issueTarget, ISSUE);
    assert.equal(granted.hasPossibleBlockers, false);

    // Custom adapter is also live.
    const customLive = evaluateLandingLinkedIssues({
      a: { ...baseArgs, adapter: "/usr/local/bin/my-adapter" },
      prepared: makePrepared([ISSUE]),
      policy,
      entries,
    });
    assert.equal(customLive.granted, true);

    // Unverifiable cases MUST NEVER grant.
    const denyCases: Array<[string, Record<string, unknown>, Prepared, Record<string, unknown>[]]> =
      [
        ["not_live", { ...baseArgs, forge_state: "/tmp/s.json" }, makePrepared([ISSUE]), goodRows],
        ["not_live", { target: PR, base: SHA_A, head: SHA_B }, makePrepared([ISSUE]), goodRows],
        ["malformed_link", baseArgs, makePrepared(["not-a-canonical-issue"]), goodRows],
        ["multiple_links", baseArgs, makePrepared([ISSUE, ISSUE_ALT]), goodRows],
        ["self_link", baseArgs, makePrepared([PR]), goodRows],
        ["repo_mismatch", baseArgs, makePrepared([OTHER_REPO_ISSUE]), goodRows],
        ["missing_implementation", baseArgs, makePrepared([ISSUE]), [revRow]],
        [
          "ambiguous_implementation",
          baseArgs,
          makePrepared([ISSUE]),
          [
            issueRow(ISSUE, "implementation", { run_id: "i1" }),
            issueRow(ISSUE, "implementation", { run_id: "i2" }),
            revRow,
          ],
        ],
        ["missing_review", baseArgs, makePrepared([ISSUE]), [implRow]],
        [
          "ambiguous_review",
          baseArgs,
          makePrepared([ISSUE]),
          [
            implRow,
            issueRow(ISSUE, "review-round", { run_id: "r1" }),
            issueRow(ISSUE, "review-round", { run_id: "r2" }),
          ],
        ],
        [
          "possible_blocker",
          baseArgs,
          makePrepared([ISSUE]),
          [
            ...goodRows,
            issueRow(ISSUE, "review-round", {
              run_id: "r-blk",
              result: "findings",
              findings: ["bug"],
            }),
          ],
        ],
      ];

    for (const [expectedReason, a, prepared, rows] of denyCases) {
      const p = join(dir, `${expectedReason}-${Math.random().toString(16).slice(2)}.jsonl`);
      writeLedger(p, rows);
      const res = evaluateLandingLinkedIssues({
        a,
        prepared,
        policy,
        entries: ledgerEntries(p, { strict: false }),
      });
      assert.equal(res.granted, false, `${expectedReason} must never grant`);
      assert.equal(res.reasonCode, expectedReason, `expected reason ${expectedReason}`);
      if (expectedReason === "possible_blocker") {
        assert.equal(res.hasPossibleBlockers, true);
        assert.equal(res.possibleBlockers.length, 1);
      }
    }
  });
});

void test("adaptLinkedIssueRows skips telemetry/correction rows and preserves blocking/eligibility flags", () => {
  withTmp((dir) => {
    const ledger = join(dir, "adapt.jsonl");
    writeLedger(ledger, [
      { event: "gate", repo: "demo", ref: ISSUE },
      { event: "review-round", component: "skill:agent-orchestration", repo: "demo", ref: ISSUE },
      issueRow(ISSUE, "review-round", { run_id: "r-clean" }),
      issueRow(ISSUE, "review-round", { run_id: "r-dirty", dirty: true }),
      issueRow(ISSUE, "review-round", { run_id: "r-blk", result: "findings" }),
    ]);
    const rows = adaptLinkedIssueRows(ledgerEntries(ledger, { strict: false }));
    assert.equal(rows.length, 3);
    const [r0, r1, r2] = rows;
    assert.ok(r0 && r1 && r2);
    assert.equal(r0.eligibleReview, true);
    assert.equal(r0.blocking, false);
    assert.equal(r1.eligibleReview, false);
    assert.equal(r1.blocking, false);
    assert.equal(r2.eligibleReview, false);
    assert.equal(r2.blocking, true);
  });
});

void test("nodeReviewEvidence fails closed with zero writes when a linked-issue blocker exists (defer in hybrid, hold in standalone)", () => {
  withTmp((dir) => {
    const ledger = join(dir, "blocker.jsonl");
    const before = writeLedger(ledger, [
      prCleanRow(),
      issueRow(ISSUE, "review-round", {
        run_id: "r-blk",
        base: SHA_C,
        head: SHA_B,
        result: "findings",
        findings: ["blocking-issue"],
      }),
    ]);
    const a: Record<string, unknown> = {
      adapter: "github",
      target: PR,
      ref: PR,
      risk: "low",
      base: SHA_A,
      head: SHA_B,
      ledger,
    };
    const hybrid = makeRC(dir, ledger, { ...a }, makePrepared([ISSUE]));
    assert.throws(
      () => nodeReviewEvidence(hybrid.rc, null, (l) => void hybrid.out.push(l)),
      (err: unknown) => err instanceof Error && err.message === "linked-issue blocker",
      "hybrid mode must defer on linked-issue blocker with zero writes",
    );
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.deepEqual(readdirSync(dir), ["blocker.jsonl"]);

    const { rc, holds, out } = makeRC(dir, ledger, a, makePrepared([ISSUE]));
    const ev = runWithoutPython(() => nodeReviewEvidence(rc, null, (l) => void out.push(l)));
    assert.equal(ev, 3, "standalone linked-issue blocker must hold closed");
    assert.equal(holds.length, 1);
    const hold = holds[0];
    assert.ok(hold);
    assert.equal(hold.r, "review-identity");
    assert.equal(hold.rec, false, "hold must perform zero writes");
    assert.ok((hold.act ?? "").includes("hold landing;"));
    assert.ok((hold.act ?? "").includes("blocking linked-issue findings"));
    assert.ok((hold.act ?? "").includes("rerun"));
    assert.equal(readFileSync(ledger, "utf8"), before);
    assert.deepEqual(readdirSync(dir), ["blocker.jsonl"]);
  });
});

void test("nodeReviewEvidence + nodeApprovedLanding: positive control has NO false hold when PR review is clean and linked issue has no blockers", () => {
  withTmp((dir) => {
    const ledger = join(dir, "clean-pr.jsonl");
    writeLedger(ledger, [prCleanRow()]);
    const a: Record<string, unknown> = {
      adapter: "github",
      target: PR,
      ref: PR,
      risk: "low",
      base: SHA_A,
      head: SHA_B,
      ledger,
    };
    const { rc, holds, out } = makeRC(dir, ledger, a, makePrepared([ISSUE]));
    // evaluateLandingLinkedIssues returns granted: false (missing_implementation), hasPossibleBlockers: false.
    const ev = nodeReviewEvidence(rc, null, (l) => void out.push(l));
    assert.equal(typeof ev, "object", `unexpected hold: ${JSON.stringify({ ev, holds, out })}`);
    assert.equal(holds.length, 0);
    const app = nodeReviewApproval(rc, ev as RevEv, null, (l) => void out.push(l));
    assert.equal(typeof app, "object");
    // Without landingPreflight, nodeApprovedLanding hits preflight hold (NOT review-identity).
    const rcCode = nodeApprovedLanding(rc, ev as RevEv, app as RevApp, [null, null], (l) => {
      out.push(l);
    });
    assert.equal(rcCode, 3);
    assert.equal(holds[0]?.r, "preflight", "must reach preflight without false linked-issue hold");

    // If a late blocking finding is appended to the linked issue before execution, nodeApprovedLanding fails closed.
    const lateBlockerRow = issueRow(ISSUE, "review-round", {
      run_id: "r-late-blk",
      result: "findings",
      findings: ["late-finding"],
    });
    writeFileSync(ledger, readFileSync(ledger, "utf8") + JSON.stringify(lateBlockerRow) + "\n");
    const lateCode = nodeApprovedLanding(rc, ev as RevEv, app as RevApp, [null, null], (l) => {
      out.push(l);
    });
    assert.equal(lateCode, 3);
    const lateHold = holds.at(-1);
    assert.ok(lateHold);
    assert.equal(lateHold.r, "review-identity");
    assert.equal(lateHold.rec, false);
    assert.ok((lateHold.act ?? "").includes("blocking linked-issue findings"));
  });
});

void test("nodeApprovedLanding rechecks granted linked-issue edge and fails closed with zero writes on every drift mode", () => {
  const driftCases: Array<{
    readonly name: string;
    readonly expectedReason: string;
    readonly mutate: (rc: RC, ledger: string) => void;
  }> = [
    {
      name: "target_drift",
      expectedReason: "target_drift",
      mutate: (rc) => {
        rc.pre.prepared = makePrepared([ISSUE], { target: `${REPO}#99` });
      },
    },
    {
      name: "range_drift",
      expectedReason: "range_drift",
      mutate: (rc) => {
        rc.pre.prepared = makePrepared([ISSUE], { head: SHA_C });
      },
    },
    {
      name: "link_removed",
      expectedReason: "link_removed",
      mutate: (rc) => {
        rc.pre.prepared = makePrepared([]);
      },
    },
    {
      name: "link_changed",
      expectedReason: "link_changed",
      mutate: (rc) => {
        rc.pre.prepared = makePrepared([ISSUE_ALT]);
      },
    },
    {
      name: "possible_blocker_appeared",
      expectedReason: "possible_blocker",
      mutate: (_rc, ledger) => {
        const cur = readFileSync(ledger, "utf8");
        writeFileSync(
          ledger,
          cur +
            JSON.stringify(
              issueRow(ISSUE, "review-round", { run_id: "r-late-blk", result: "findings" }),
            ) +
            "\n",
        );
      },
    },
  ];

  for (const tc of driftCases) {
    withTmp((dir) => {
      const ledger = join(dir, "drift.jsonl");
      writeLedger(ledger, [
        prCleanRow(),
        issueRow(ISSUE, "implementation"),
        issueRow(ISSUE, "review-round", { run_id: "r-issue-ok" }),
      ]);
      const a: Record<string, unknown> = {
        adapter: "github",
        target: PR,
        ref: PR,
        risk: "low",
        base: SHA_A,
        head: SHA_B,
        ledger,
      };
      const { rc, holds, out } = makeRC(dir, ledger, a, makePrepared([ISSUE]));
      const ev = nodeReviewEvidence(rc, null, (l) => void out.push(l));
      assert.equal(typeof ev, "object", `${tc.name}: initial evidence should pass`);
      const app = nodeReviewApproval(rc, ev as RevEv, null, (l) => void out.push(l));
      assert.equal(typeof app, "object", `${tc.name}: approval should pass`);

      tc.mutate(rc, ledger);
      const ledgerBeforeRecheck = readFileSync(ledger, "utf8");
      const code = nodeApprovedLanding(rc, ev as RevEv, app as RevApp, [null, null], (l) => {
        out.push(l);
      });
      assert.equal(code, 3, `${tc.name}: drifted recheck must hold`);
      assert.equal(holds.length, 1);
      const hold = holds[0];
      assert.ok(hold);
      assert.equal(hold.r, "review-identity", `${tc.name}: expected review-identity hold`);
      assert.equal(hold.rec, false, `${tc.name}: drift hold must perform zero writes`);
      const act = hold.act ?? "";
      if (tc.expectedReason === "possible_blocker") {
        assert.ok(act.includes("blocking linked-issue findings"), act);
      } else {
        assert.ok(act.includes(tc.expectedReason), act);
      }
      assert.equal(readFileSync(ledger, "utf8"), ledgerBeforeRecheck);
      assert.deepEqual(readdirSync(dir), ["drift.jsonl"]);
    });
  }
});

void test("recheckLandingLinkedIssues catches stale forge_state and late blockers when initial was ungranted", () => {
  withTmp((dir) => {
    const ledger = join(dir, "recheck.jsonl");
    const policy = { repo: "demo", aliases: new Map<string, string>() };
    writeLedger(ledger, [
      issueRow(ISSUE, "implementation"),
      issueRow(ISSUE, "review-round", { run_id: "r-ok" }),
    ]);
    const a: Record<string, unknown> = { adapter: "github", target: PR, base: SHA_A, head: SHA_B };
    const entries = ledgerEntries(ledger, { strict: false });
    const initial = evaluateLandingLinkedIssues({
      a,
      prepared: makePrepared([ISSUE]),
      policy,
      entries,
    });
    assert.equal(initial.granted, true);

    // Switching to forge_state on recheck must fail closed with not_live.
    const staleRecheck = recheckLandingLinkedIssues(initial, {
      a: { ...a, forge_state: "stale.json" },
      prepared: makePrepared([ISSUE]),
      policy,
      entries,
    });
    assert.equal(staleRecheck.granted, false);
    assert.equal(staleRecheck.reasonCode, "not_live");
    assert.equal(staleRecheck.shouldHold, true);

    // Initial ungranted (missing_implementation), then late blocker appears -> shouldHold: true.
    writeLedger(ledger, [prCleanRow()]);
    const ungranted = evaluateLandingLinkedIssues({
      a,
      prepared: makePrepared([ISSUE]),
      policy,
      entries: ledgerEntries(ledger, { strict: false }),
    });
    assert.equal(ungranted.granted, false);
    assert.equal(ungranted.hasPossibleBlockers, false);

    const noDrift = recheckLandingLinkedIssues(ungranted, {
      a,
      prepared: makePrepared([ISSUE]),
      policy,
      entries: ledgerEntries(ledger, { strict: false }),
    });
    assert.equal(noDrift.shouldHold, false);

    writeLedger(ledger, [
      prCleanRow(),
      issueRow(ISSUE, "review-round", { run_id: "r-late", result: "findings" }),
    ]);
    const lateBlocker = recheckLandingLinkedIssues(ungranted, {
      a,
      prepared: makePrepared([ISSUE]),
      policy,
      entries: ledgerEntries(ledger, { strict: false }),
    });
    assert.equal(lateBlocker.hasPossibleBlockers, true);
    assert.equal(lateBlocker.shouldHold, true);
  });
});
