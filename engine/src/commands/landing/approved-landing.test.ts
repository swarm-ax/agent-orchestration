// Inventory (B7a P8b, Part of #617, target <= 450 prod SLOC, 0 .py edits):
// - engine/src/commands/landing/approved-receipt.ts: missingAdjudicationsBlock,
//   renderAdjudicationsBlock, buildReceiptInputs, buildReceiptEvidence, appendMergeChainChecked
// - engine/src/commands/landing/approved-landing.ts: projectLanding, approvedLanding
// - engine/src/commands/landing/entry-p8b.ts: dedicated barrel re-exporting all P8b public APIs
// Unit tests for B7a P8b (`_approved_landing`, receipt builders, adjudications, merge chain).
import assert from "node:assert/strict";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import { fingerprint } from "./args.ts";
import {
  appendMergeChainChecked,
  approvedLanding,
  buildReceiptEvidence,
  buildReceiptInputs,
  missingAdjudicationsBlock,
  projectLanding,
  renderAdjudicationsBlock,
  type ApprovedLandingInput,
  type ApprovedLandingPorts,
  type ChainState,
  type MergeChainPorts,
} from "./entry-p8b.ts";
import { PyOSError, PyUnicodeError, PyValueError } from "./forge/errors.ts";
import { PyTimeoutError } from "./forge/state-files.ts";
import type { JsonObject, Prepared, Reminder } from "./ports.ts";

const HEAD = "a".repeat(40);
const BASE = "b".repeat(40);
const NOW = { ms: Date.UTC(2026, 11, 24, 12, 30, 45), offsetMinutes: 0 };
const toYaml = (obj: unknown): YamlMap => parseYaml(JSON.stringify(obj)) as YamlMap;
const ADJ = {
  finding_id: "F1",
  original_class: "security",
  adjudicated_class: "accepted-risk",
  reason_code: "unreachable_guard",
  evidence_ref: "src/app.py:12",
  note: "Guard rejects this input",
  actor_role: "orchestrator",
};
const PREPARED: Prepared = {
  item: { repo: "github.com/org/repo", itemId: "42", ref: "github.com/org/repo#42" },
  state: {
    repo: "github.com/org/repo",
    target: "github.com/org/repo#42",
    base: BASE,
    base_ref: "main",
    head: HEAD,
    body: "## Orchestrator adjudications\n- F1 (security)\n",
  },
};

function makeBaseInput(overrides: Partial<ApprovedLandingInput> = {}): ApprovedLandingInput {
  const row = { event: "review-round", run_id: "r1", result: "clean" };
  return {
    a: { ref: "github.com/org/repo#42", risk: "low", adapter: null, merge_method: null },
    preflight: { clearing: false, prepared: null, policySource: ".agents/orchestration.md" },
    policy: {
      parsed: { Land: "gh pr merge --squash" },
      assets: toYaml({ preferences: {} }),
      signal: "none",
      adapterAttestation: null,
      ref: "github.com/org/repo#42",
      now: NOW,
      repo: "org/repo",
      ledgerPath: "/tmp/ledger.jsonl",
      options: { max_rounds: 3 },
      required: false,
      legacyItem: null,
      queue: false,
      targetPolicy: { Land: "gh pr merge --squash" },
      harness: "codex",
    },
    evidence: {
      available: ["prov-a:alpha-one"],
      catalog: null,
      rows: [row],
      disclosureRows: [],
      head: HEAD,
      ready: [row],
      chain: null,
    },
    approval: {
      catalog: null,
      attested: new Map(),
      qualifying: {
        author: { role: "implementer", model: "alpha-one" },
        review: { run_id: "r1", model: "beta-one" },
      },
      ready: [row],
    },
    waivedVerification: null,
    capRecovery: null,
    capFinal: null,
    ...overrides,
  };
}

function makePorts(overrides: Partial<ApprovedLandingPorts> = {}) {
  const emitted: string[] = [];
  const reminders: Reminder[] = [];
  const calls: string[] = [];
  const grants: Record<string, string> = {};
  const mergeChain: MergeChainPorts = {
    realpath: (p) => p,
    makedirs: (d) => calls.push(`makedirs:${d}`),
    lock: (lp, work) => (calls.push(`lock:${lp}`), work()),
    recheck: (_lp, _dl, onStable) => (calls.push("recheck"), onStable(), null),
    appendLedger: (lp, entry, keys) => calls.push(`append:${lp}:${String(entry["event"])}:${keys.join(",")}`),
    ledgerRevision: () => "rev-2",
  };
  const ports: ApprovedLandingPorts = {
    emit: (line) => emitted.push(line),
    defer: (rem) => reminders.push(rem),
    realpath: (p) => `/real/${p}`,
    checkTarget: () => undefined,
    setGrant: (k, v) => void (grants[k] = v),
    onPassed: () => void calls.push("passed"),
    mergeChain,
    finishLanding: ({ action }) => (
      calls.push(`finish:${action}`),
      { rc: 0, action, recorded: null, lastReason: null, passed: true }
    ),
    ...overrides,
  };
  return { ports, emitted, reminders, calls, grants };
}

test("missingAdjudicationsBlock: filtering, HTML comments, boundaries, and Defers", () => {
  assert.equal(missingAdjudicationsBlock([], null), null);
  const nonOrch = { run_id: "r1", _adjudications: [{ ...ADJ, actor_role: "owner" }] };
  const otherClass = { run_id: "r2", _adjudications: [{ ...ADJ, original_class: "other" }] };
  assert.equal(missingAdjudicationsBlock([nonOrch, otherClass], null), null);
  assert.equal(
    missingAdjudicationsBlock(
      [{ run_id: "r1", _adjudications: [ADJ] }, { run_id: "r2", resolves: ["r1"] }],
      null,
    ),
    null,
  );
  assert.equal(
    missingAdjudicationsBlock(
      [{ run_id: "bad id", _adjudications: [ADJ] }, { run_id: "r2", resolves: ["bad resolve"] }],
      null,
    ),
    null,
  );

  const active = [{ run_id: "r1", _adjudications: [ADJ] }];
  const rendered = renderAdjudicationsBlock([ADJ]);
  assert.equal(
    rendered,
    "## Orchestrator adjudications\n" +
      "- F1 (security \u2192 accepted-risk): unreachable_guard \u2014 Guard rejects this input (src/app.py:12)",
  );
  assert.equal(missingAdjudicationsBlock(active, null), rendered);
  assert.equal(
    missingAdjudicationsBlock(active, { state: { body: "<!--\n## Orchestrator adjudications\n- F1\n-->\n" } }),
    rendered,
  );
  assert.equal(
    missingAdjudicationsBlock(active, { state: { body: "## Orchestrator adjudications\n<!-- unclosed F1" } }),
    rendered,
  );
  assert.equal(
    missingAdjudicationsBlock(active, { state: { body: "## Orchestrator adjudications\n### Sub\n- F1\n## Next\n" } }),
    null,
  );
  assert.equal(
    missingAdjudicationsBlock(active, { state: { body: "## Orchestrator adjudications\n## Next\n- F1\n" } }),
    rendered,
  );
  for (const badToken of ["F10", "F1.2", "F1-a", "xF1", "_F1"]) {
    assert.equal(
      missingAdjudicationsBlock(active, { state: { body: `## Orchestrator adjudications\n- ${badToken}\n` } }),
      rendered,
    );
  }
  assert.equal(missingAdjudicationsBlock(active, PREPARED), null);
  assert.throws(() => missingAdjudicationsBlock([{ resolves: "r1" }], null), Defer);
  assert.throws(() => missingAdjudicationsBlock([{ _adjudications: "bad" }], null), Defer);
  assert.throws(() => missingAdjudicationsBlock([{ run_id: "r1", _adjudications: [123] }], null), Defer);
});

test("buildReceiptInputs and buildReceiptEvidence: exact keys, defaults, and conditional fields", () => {
  const cat = toYaml({
    models: [
      { id: "beta-one", family: "beta", provider: "p2", rating: 62 },
      { id: "alpha-one", family: "alpha", provider: "p1", rating: 60 },
      { id: "unrated-one", family: "gamma", provider: "p3", rating: "unrated" },
    ],
  });
  const inputs = buildReceiptInputs({
    a: { adapter: "github", merge_method: "" },
    policy: {
      signal: "status:review/cross-family/check",
      options: { max_rounds: 3 },
      required: true,
      legacyItem: { repo: "org/repo", ref: "pr-1" },
      parsed: {
        "High risk": ["auth/**"],
        Land: "gh pr merge",
        "Merge-queue": "on",
        "Merge-queue-checks": "in-queue",
        "Merged-result check": ["pytest"],
        "Merged-result env": ["CI"],
      },
      assets: toYaml({ preferences: { review: { attest: "orchestrator-with-run-id" } } }),
      queue: true,
      harness: "claude",
    },
    policySource: ".agents/orchestration.md",
    available: ["p2:beta-one", "p1:alpha-one", "p3:unrated-one"],
    catalog: cat,
    realpath: (p) => `/resolved/${p}`,
    followups: { holdHours: 12, followups: [{ ref: "r", kind: "resume" }], landingAction: "land now" },
  });
  assert.deepEqual(inputs["families"], ["alpha", "beta"]);
  assert.equal(inputs["attest"], "orchestrator-with-run-id");
  assert.equal(inputs["merge_method"], "squash");
  assert.equal(inputs["enqueue"], true);
  assert.equal(inputs["merge_queue_checks"], "in-queue");
  assert.equal(inputs["hold_hours"], 12);
  assert.deepEqual(inputs["followups"], [{ ref: "r", kind: "resume" }]);
  assert.equal(inputs["landing_action"], "land now");
  assert.equal(inputs["harness"], "claude");

  const minimal = buildReceiptInputs({
    a: { adapter: "~/bin/adp", merge_method: "rebase" },
    policy: {
      signal: "none",
      options: {},
      required: false,
      legacyItem: null,
      parsed: {},
      assets: toYaml({ preferences: { review: { attest: "bogus" } } }),
      queue: false,
    },
    policySource: null,
    available: null,
    catalog: null,
    realpath: (p) => `/resolved/${p}`,
  });
  assert.equal(minimal["adapter"], "/resolved/~/bin/adp");
  assert.equal(minimal["merge_method"], null);
  assert.equal(minimal["attest"], "reviewer");
  assert.deepEqual(minimal["high_risk"], []);
  assert.deepEqual(minimal["merged_result_env"], []);
  assert.equal(minimal["land"], null);
  assert.equal(minimal["harness"], null);
  assert.equal(Object.hasOwn(minimal, "enqueue"), false);
  assert.equal(Object.hasOwn(minimal, "merge_queue_checks"), false);
  assert.equal(Object.hasOwn(minimal, "hold_hours"), false);

  const r1 = { run_id: "r1" }, r2 = { run_id: "r2" };
  const att1 = { signal: { ok: true } };
  const ev = buildReceiptEvidence({
    qualifying: null,
    ready: [r1, r2],
    attested: new Map([[r1, att1]]),
    rows: [r1, r2],
    waivedVerification: { waiver: { approval: "https://ex" } },
    chain: { merges: ["c".repeat(40)] },
  });
  assert.deepEqual(ev, {
    selected: { reviews: [r1, r2] },
    rounds: [r1, r2],
    waived_verification: { waiver: { approval: "https://ex" } },
    attestations: [att1],
    merge_chain: { merges: ["c".repeat(40)] },
  });

  const evMin = buildReceiptEvidence({
    qualifying: { author: { role: "implementer" }, review: r1 },
    ready: [r1],
    attested: new Map(),
    rows: [r1],
    chain: {},
  });
  assert.equal(Object.hasOwn(evMin, "waived_verification"), false);
  assert.equal(Object.hasOwn(evMin, "merge_chain"), false);
});

test("appendMergeChainChecked: lock, recheck, revalidated state, reminders, and error holds", () => {
  const appended: Array<{ entry: Record<string, unknown>; keys: readonly string[] }> = [];
  const reminders: Reminder[] = [];
  let rev: unknown = null;
  const ports: MergeChainPorts = {
    realpath: (p) => p,
    makedirs: () => undefined,
    lock: (_lp, work) => work(),
    recheck: (_lp, _dl, onStable) => (onStable(), null),
    appendLedger: (_lp, entry, keys) => void appended.push({ entry: { ...entry }, keys }),
    ledgerRevision: () => "rev-after",
  };
  const res = appendMergeChainChecked(
    {
      a: {},
      ledgerPath: "/tmp/l.jsonl",
      repo: "org/repo",
      ref: "pr-1",
      now: NOW,
      attempt: "run-9",
      chain: { merges: ["m1", "m2"], review_run: "old-run" },
      head: HEAD,
      defer: (r) => reminders.push(r),
      setEvidenceRevision: (r) => {
        rev = r;
      },
    },
    ports,
  );
  assert.equal(res, null);
  assert.equal(rev, "rev-after");
  assert.equal(appended[0]?.entry["review_run"], "run-9");
  assert.equal(appended[0]?.entry["ts"], "2026-12-24T12:30:45+00:00");
  assert.equal(appended[0]?.keys.includes("ts"), false);
  assert.deepEqual(
    reminders.map((r) => `${r.prefix}${String(r.produce())}`),
    ["advisory: chained merge m1", "advisory: chained merge m2"],
  );

  appended.length = 0;
  reminders.length = 0;
  let state: ChainState | null = null;
  const res2 = appendMergeChainChecked(
    {
      a: { _landing_evidence_revision: "rev-1" },
      ledgerPath: "/tmp/l.jsonl",
      repo: "org/repo",
      ref: "pr-1",
      now: NOW,
      attempt: "run-9",
      chain: { merges: ["m1"] },
      head: HEAD,
      revalidatedChainState: () => state,
      defer: (r) => reminders.push(r),
    },
    {
      ...ports,
      recheck: (_lp, _dl, onStable) => {
        state = [{ merges: ["m9"], review_run: "x" }, BASE, "run-reval"];
        onStable();
        return null;
      },
    },
  );
  assert.equal(res2, null);
  assert.equal(appended[0]?.entry["head"], BASE);
  assert.equal(appended[0]?.entry["review_run"], "run-reval");
  assert.deepEqual(reminders.map((r) => r.produce()), ["chained merge m9"]);

  for (const err of [
    new PyOSError("ro"),
    new PyTimeoutError("to"),
    new PyUnicodeError("uni"),
    new PyValueError("val"),
  ]) {
    const held = appendMergeChainChecked(
      {
        a: {},
        ledgerPath: "/tmp/l.jsonl",
        repo: "org/repo",
        ref: "pr-1",
        now: NOW,
        attempt: null,
        chain: { merges: ["m1"] },
        head: HEAD,
        defer: () => undefined,
      },
      { ...ports, appendLedger: () => { throw err; } },
    );
    assert.equal(held?.rc, 3);
    assert.equal(held?.lastReason, "merge-chain-ledger");
  }
});

test("projectLanding and approvedLanding: all decision branches", () => {
  assert.equal(projectLanding(3).typedNextAction, "hold");
  assert.equal(projectLanding(0, null, false).typedNextAction, "done");
  assert.deepEqual(projectLanding(0, "r1", true).evidenceUsed, ["r1"]);

  {
    const { ports, emitted, calls } = makePorts();
    const res = approvedLanding(
      makeBaseInput({
        evidence: { ...makeBaseInput().evidence, disclosureRows: [{ run_id: "r1", _adjudications: [ADJ] }] },
      }),
      ports,
    );
    assert.equal(res.stop.lastReason, "adjudications");
    assert.equal(emitted.length, 1);
    assert.ok(res.stop.action?.includes("supply --adapter or --forge-state to read it and rerun"));
    assert.deepEqual(calls, []);
  }

  {
    const exc = { repo: "org/repo", ref: "pr-1", base: BASE, head: HEAD, approval: "https://ex" };
    const { ports, grants } = makePorts();
    const res = approvedLanding(
      makeBaseInput({
        preflight: { clearing: true, prepared: null, policySource: null },
        approval: {
          catalog: null,
          attested: new Map(),
          qualifying: { author: { role: "implementer" }, exception: exc },
          ready: [],
        },
      }),
      ports,
    );
    assert.equal(res.stop.lastReason, "followup-clear-missing");
    assert.equal(res.exceptionGrant, fingerprint(exc as JsonObject));
    assert.equal(grants["exception"], res.exceptionGrant);
  }

  {
    const { ports, calls } = makePorts();
    const res = approvedLanding(
      makeBaseInput({
        a: { ref: "github.com/org/repo#42", risk: "low", _revalidate_only: true },
        evidence: { ...makeBaseInput().evidence, chain: { merges: ["m1"] } },
      }),
      ports,
    );
    assert.equal(res.stop.rc, 0);
    assert.deepEqual(res.revalidatedChainState, [{ merges: ["m1"] }, HEAD, "r1"]);
    assert.deepEqual(calls, []);
  }

  {
    const { ports } = makePorts({
      projectLanding: () => ({ ...projectLanding(0, "r1", true), permission: false }),
    });
    const res = approvedLanding(makeBaseInput(), ports);
    assert.equal(res.stop.lastReason, "review");
    assert.equal(res.stop.action, "hold landing; rerun land-check --plan");
  }

  {
    const { ports, emitted, calls } = makePorts({
      followupInputs: () => ({
        catalog: toYaml({ models: [] }),
        exposed: null,
        holdHours: 24,
        allFollowups: [],
        followups: [[{ kind: "resume" }, "pr-1"]],
        hold: null,
      }),
      followupDecision: ({ approve }) => approve("land now; schedule wakeup"),
    });
    const base = makeBaseInput();
    const res = approvedLanding(
      makeBaseInput({ a: { ...base.a, risk: "high" }, policy: { ...base.policy, queue: true } }),
      ports,
    );
    assert.equal(res.stop.rc, 0);
    assert.equal(res.stop.action, "use the queue commands above; schedule wakeup");
    assert.equal(res.manualLand, "gh pr merge --squash");
    assert.equal(calls[0], "passed");
    assert.ok(emitted.some((l) => l.startsWith("enqueue:")));
  }
});

test("Write guard (Check #62): Defer occurs before any write, lock, or output", () => {
  const a: Record<string, unknown> = { ref: "github.com/org/repo#42", risk: "low", adapter: 123 };
  const beforeA = { ...a };
  const { ports, emitted, calls } = makePorts();
  const base = makeBaseInput();
  assert.throws(
    () =>
      approvedLanding(
        makeBaseInput({
          a,
          preflight: { ...base.preflight, prepared: PREPARED },
          evidence: { ...base.evidence, chain: { merges: ["m1"] } },
        }),
        ports,
      ),
    Defer,
  );
  assert.deepEqual(calls, []);
  assert.deepEqual(emitted, []);
  assert.deepEqual(a, beforeA);

  const p2 = makePorts();
  assert.throws(
    () =>
      approvedLanding(
        makeBaseInput({
          policy: { ...base.policy, queue: true, targetPolicy: { Land: ["bad"] } },
          evidence: { ...base.evidence, chain: { merges: ["m1"] } },
        }),
        p2.ports,
      ),
    Defer,
  );
  assert.deepEqual(p2.calls, []);
  assert.deepEqual(p2.emitted, []);

  const mcCalls: string[] = [];
  assert.throws(
    () =>
      appendMergeChainChecked(
        {
          a: { _wait_checks_deadline: "bad" },
          ledgerPath: "/tmp/l.jsonl",
          repo: "org/repo",
          ref: "pr-1",
          now: NOW,
          attempt: null,
          chain: { merges: ["m1"] },
          head: HEAD,
          defer: () => undefined,
        },
        {
          ...ports.mergeChain,
          makedirs: () => mcCalls.push("makedirs"),
          lock: () => mcCalls.push("lock"),
          appendLedger: () => mcCalls.push("append"),
        },
      ),
    Defer,
  );
  assert.deepEqual(mcCalls, []);
});
