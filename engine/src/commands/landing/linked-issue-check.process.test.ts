// Differential parity tests: compare landing linked-issue-check.ts directly against
// Python orch_gate_identity_issue_edges.py + orch_identity_scope_io.py on real ledger files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { ledgerEntries } from "../review/entry.ts";
import { parseForgeItem, type Prepared } from "./entry.ts";
import { evaluateLandingLinkedIssues, recheckLandingLinkedIssues } from "./linked-issue-check.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const [SHA_A, SHA_B, SHA_C] = ["a", "b", "c"].map((c) => c.repeat(40)) as [string, string, string];
const REPO = "github.com/org/demo";
const PR = `${REPO}#42`;
const ISSUE = `${REPO}#8`;
const ISSUE_ALT = `${REPO}#9`;
const OTHER = "github.com/org/other#8";

type EvalCase = {
  readonly op: "evaluate";
  readonly name: string;
  readonly a: Record<string, unknown>;
  readonly prTarget: string;
  readonly project: string | null;
  readonly base: string | null;
  readonly head: string | null;
  readonly linkedIssues: readonly string[] | null;
  readonly rows: readonly Record<string, unknown>[];
  readonly aliases?: Record<string, string>;
};

type RecheckCase = {
  readonly op: "recheck";
  readonly name: string;
  readonly initial: EvalCase;
  readonly execA: Record<string, unknown>;
  readonly execTarget: string | null;
  readonly execBase: string | null;
  readonly execHead: string | null;
  readonly execLinkedIssues: readonly string[] | null;
  readonly rows: readonly Record<string, unknown>[];
  readonly aliases?: Record<string, string>;
};

type DiffCase = EvalCase | RecheckCase;

const PYTHON_ORACLE = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
c = core._sibling_module("orch_gate_contract")
issue_mod = core._sibling_module("orch_gate_identity_issue_edges")
scope_io = core._sibling_module("orch_identity_scope_io")

def classify_source(a):
    fs = a.get("forge_state")
    if isinstance(fs, str) and fs:
        return "forge_state"
    ad = a.get("adapter")
    if ad == "github":
        return "github"
    if isinstance(ad, str) and ad:
        return "adapter"
    return None

def build_rows(raw_rows):
    skip = ("identity-correction", "gate", "usage", "quota-sample")
    out = []
    for pos, raw in enumerate(raw_rows):
        if raw.get("event") in skip or raw.get("component") == core._ledger.SKILL_COMPONENT:
            continue
        se = scope_io.build_scope_entry(core, pos, raw)
        out.append(issue_mod.LinkedIssueRow(
            row=se.row, event=se.event, base=se.base, head=se.head,
            digest=se.digest, position=se.position, raw_ref=se.raw_ref,
            eligible_review=se.eligible_review, blocking=se.blocking,
        ))
    return out

def ser(res):
    return {
        "granted": res.granted,
        "edge": None if res.edge is None else {
            "prTarget": res.edge.pr_target,
            "issueTarget": res.edge.issue_target,
            "canonicalProject": res.edge.canonical_project,
            "base": res.edge.base,
            "head": res.edge.head,
            "implementationDigest": res.edge.implementation_digest,
            "reviewDigest": res.edge.review_digest,
        },
        "reasonCode": res.reason_code,
        "possibleBlockers": list(res.possible_blockers),
        "hasPossibleBlockers": res.has_possible_blockers,
    }

def run_eval(s):
    return issue_mod.evaluate_linked_issue_edge(
        c, pr_target=s["prTarget"], pr_project=s["project"],
        verified_base=s["base"], verified_head=s["head"],
        live_links=s["linkedIssues"], live_source=classify_source(s["a"]),
        rows=build_rows(s["rows"]), aliases=s.get("aliases"),
        reader="linked_issue",
    )

out = []
for case in json.load(sys.stdin):
    if case["op"] == "evaluate":
        out.append(ser(run_eval(case)))
    else:
        init = run_eval(case["initial"])
        out.append(ser(issue_mod.recheck_linked_issue_edge(
            c, init,
            execution_target=case["execTarget"],
            execution_base=case["execBase"],
            execution_head=case["execHead"],
            execution_live_links=case["execLinkedIssues"],
            execution_source=classify_source(case["execA"]),
            rows=build_rows(case["rows"]), aliases=case.get("aliases"),
            reader="linked_issue_recheck",
        )))
print(json.dumps(out))
`;

function runPython(cases: readonly DiffCase[]): unknown[] {
  const scratch = mkdtempSync(join(tmpdir(), "ao-li-diff-py-"));
  try {
    const res = spawnSync("python3", ["-c", PYTHON_ORACLE], {
      cwd: ROOT,
      encoding: "utf8",
      env: {
        PATH: process.env.PATH ?? "",
        HOME: scratch,
        CODEX_HOME: join(scratch, "codex"),
        CLAUDE_CONFIG_DIR: join(scratch, "claude"),
        AO_NO_DAEMON: "1",
        PYTHONIOENCODING: "utf-8",
      },
      input: JSON.stringify(cases),
      maxBuffer: 16 * 1024 * 1024,
    });
    assert.equal(res.status, 0, res.stderr);
    return JSON.parse(res.stdout) as unknown[];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

function proven(target: string, event: string, extra: Record<string, unknown> = {}) {
  const [repo = "", item = ""] = target.split("#");
  const slash = repo.indexOf("/");
  return {
    event,
    repo: "demo",
    ref: target,
    base: SHA_A,
    head: SHA_B,
    dirty: false,
    ...(event === "review-round" ? { result: "clean", run_id: "r1" } : {}),
    ref_identity: {
      version: 1,
      kind: "pr",
      authority: repo.slice(0, slash),
      repo_path: repo.slice(slash + 1),
      item_id: item,
      proof: { fetch: repo },
    },
    ...extra,
  };
}

function makePrep(
  target: string | null,
  base: string | null,
  head: string | null,
  linked: readonly string[] | null,
): Prepared | null {
  const item = target !== null ? parseForgeItem(target) : undefined;
  if (item === undefined) return null;
  return {
    item,
    state: {
      repo: item.repo,
      target: target ?? "",
      base: base ?? "",
      base_ref: "main",
      head: head ?? "",
      ...(linked === null ? {} : { linked_issues: linked }),
    },
  };
}

function runTs(cases: readonly DiffCase[]): unknown[] {
  const dir = mkdtempSync(join(tmpdir(), "ao-li-diff-ts-"));
  try {
    const load = (rows: readonly Record<string, unknown>[], tag: string) => {
      const p = join(dir, `${tag}.jsonl`);
      writeFileSync(p, rows.map((r) => JSON.stringify(r)).join("\n") + (rows.length ? "\n" : ""));
      return ledgerEntries(p, { strict: false });
    };
    const ser = (
      res:
        | ReturnType<typeof evaluateLandingLinkedIssues>
        | ReturnType<typeof recheckLandingLinkedIssues>,
    ) => ({
      granted: res.granted,
      edge:
        res.edge === null
          ? null
          : {
              prTarget: res.edge.prTarget,
              issueTarget: res.edge.issueTarget,
              canonicalProject: res.edge.canonicalProject,
              base: res.edge.base,
              head: res.edge.head,
              implementationDigest: res.edge.implementationDigest,
              reviewDigest: res.edge.reviewDigest,
            },
      reasonCode: res.reasonCode,
      possibleBlockers: [...res.possibleBlockers],
      hasPossibleBlockers: res.hasPossibleBlockers,
    });
    return cases.map((c, idx) => {
      const aliases = new Map(Object.entries(c.aliases ?? {}));
      if (c.op === "evaluate") {
        const prepared = makePrep(c.prTarget, c.base, c.head, c.linkedIssues);
        const a = {
          ...c.a,
          target: c.prTarget,
          ...(c.base !== null ? { base: c.base } : {}),
          ...(c.head !== null ? { head: c.head } : {}),
          ...(prepared === null && c.linkedIssues !== null
            ? { _linked_issues: c.linkedIssues }
            : {}),
        };
        return ser(
          evaluateLandingLinkedIssues({
            a,
            prepared,
            policy: { repo: c.project, aliases },
            entries: load(c.rows, `e${idx}`),
          }),
        );
      }
      const initPrep = makePrep(
        c.initial.prTarget,
        c.initial.base,
        c.initial.head,
        c.initial.linkedIssues,
      );
      const initA = {
        ...c.initial.a,
        target: c.initial.prTarget,
        ...(c.initial.base !== null ? { base: c.initial.base } : {}),
        ...(c.initial.head !== null ? { head: c.initial.head } : {}),
      };
      const initial = evaluateLandingLinkedIssues({
        a: initA,
        prepared: initPrep,
        policy: { repo: c.initial.project, aliases },
        entries: load(c.initial.rows, `ri${idx}`),
      });
      const execPrep = makePrep(c.execTarget, c.execBase, c.execHead, c.execLinkedIssues);
      const execA = {
        ...c.execA,
        ...(c.execTarget !== null ? { target: c.execTarget } : {}),
        ...(c.execBase !== null ? { base: c.execBase } : {}),
        ...(c.execHead !== null ? { head: c.execHead } : {}),
        ...(execPrep === null && c.execLinkedIssues !== null
          ? { _linked_issues: c.execLinkedIssues }
          : {}),
      };
      return ser(
        recheckLandingLinkedIssues(initial, {
          a: execA,
          prepared: execPrep,
          policy: { repo: c.initial.project, aliases },
          entries: load(c.rows, `re${idx}`),
        }),
      );
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

void test("linked-issue-check matches Python orch_gate_identity_issue_edges + scope_io on live, stale, blocker, legacy, and drift cases", () => {
  const implRow = proven(ISSUE, "implementation");
  const reviewRow = proven(ISSUE, "review-round");
  const validRows = [implRow, reviewRow];
  const baseEval: EvalCase = {
    op: "evaluate",
    name: "live-github-granted",
    a: { adapter: "github" },
    prTarget: PR,
    project: "demo",
    base: SHA_A,
    head: SHA_B,
    linkedIssues: [ISSUE],
    rows: validRows,
  };
  const cases: DiffCase[] = [
    baseEval,
    { ...baseEval, name: "live-custom-adapter", a: { adapter: "/bin/custom" } },
    {
      ...baseEval,
      name: "stale-forge-state-never-grants",
      a: { adapter: "github", forge_state: "state.json" },
    },
    { ...baseEval, name: "missing-source-never-grants", a: {} },
    { ...baseEval, name: "malformed-link", linkedIssues: ["bad-link"] },
    { ...baseEval, name: "multiple-links", linkedIssues: [ISSUE, ISSUE_ALT] },
    { ...baseEval, name: "self-link", linkedIssues: [PR] },
    { ...baseEval, name: "repo-mismatch", linkedIssues: [OTHER] },
    { ...baseEval, name: "missing-impl", rows: [reviewRow] },
    { ...baseEval, name: "missing-review", rows: [implRow] },
    {
      ...baseEval,
      name: "blocker-preserved-even-when-stale",
      a: { forge_state: "state.json" },
      rows: [
        ...validRows,
        proven(ISSUE, "review-round", { run_id: "blk", result: "findings", base: SHA_C }),
      ],
    },
    {
      ...baseEval,
      name: "legacy-flattened-issue-url-granted",
      rows: [
        {
          event: "implementation",
          repo: "demo",
          ref: "https:-github.com-org-demo-issues-8",
          base: SHA_A,
          head: SHA_B,
        },
        {
          event: "review-round",
          repo: "demo",
          ref: "https:-github.com-org-demo-issues-8",
          base: SHA_A,
          head: SHA_B,
          result: "clean",
          dirty: false,
          run_id: "leg-r1",
        },
      ],
    },
    {
      op: "recheck",
      name: "recheck-clean-pass",
      initial: baseEval,
      execA: { adapter: "github" },
      execTarget: PR,
      execBase: SHA_A,
      execHead: SHA_B,
      execLinkedIssues: [ISSUE],
      rows: validRows,
    },
    {
      op: "recheck",
      name: "recheck-target-drift",
      initial: baseEval,
      execA: { adapter: "github" },
      execTarget: `${REPO}#99`,
      execBase: SHA_A,
      execHead: SHA_B,
      execLinkedIssues: [ISSUE],
      rows: validRows,
    },
    {
      op: "recheck",
      name: "recheck-range-drift",
      initial: baseEval,
      execA: { adapter: "github" },
      execTarget: PR,
      execBase: SHA_A,
      execHead: SHA_C,
      execLinkedIssues: [ISSUE],
      rows: validRows,
    },
    {
      op: "recheck",
      name: "recheck-link-removed",
      initial: baseEval,
      execA: { adapter: "github" },
      execTarget: PR,
      execBase: SHA_A,
      execHead: SHA_B,
      execLinkedIssues: [],
      rows: validRows,
    },
    {
      op: "recheck",
      name: "recheck-link-changed",
      initial: baseEval,
      execA: { adapter: "github" },
      execTarget: PR,
      execBase: SHA_A,
      execHead: SHA_B,
      execLinkedIssues: [ISSUE_ALT],
      rows: validRows,
    },
    {
      op: "recheck",
      name: "recheck-stale-source",
      initial: baseEval,
      execA: { forge_state: "state.json" },
      execTarget: PR,
      execBase: SHA_A,
      execHead: SHA_B,
      execLinkedIssues: [ISSUE],
      rows: validRows,
    },
    {
      op: "recheck",
      name: "recheck-late-blocker",
      initial: baseEval,
      execA: { adapter: "github" },
      execTarget: PR,
      execBase: SHA_A,
      execHead: SHA_B,
      execLinkedIssues: [ISSUE],
      rows: [...validRows, proven(ISSUE, "review-round", { run_id: "late", result: "findings" })],
    },
  ];

  const [pyOut, tsOut] = [runPython(cases), runTs(cases)];
  for (const [i, c] of cases.entries()) {
    assert.deepEqual(tsOut[i], pyOut[i], `parity mismatch on case: ${c.name}`);
  }
});
