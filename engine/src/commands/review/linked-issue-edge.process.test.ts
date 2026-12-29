// Differential parity tests: compare TypeScript linked-issue-edge.ts directly against
// skills/agent-orchestration/scripts/orch_gate_identity_issue_edges.py (and
// orch_identity_scope_io._is_blocking_row / _is_eligible_review_row for raw ledger row inputs).
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { pyJsonLoads, type PyObject } from "../landing/forge/py-json.ts";
import { derive, type Decoded } from "../shared/identity-sources.ts";
import {
  classifyLiveSource,
  evaluateLinkedIssueEdge,
  recheckLinkedIssueEdge,
  type EvaluateLinkedIssueEdgeResult,
  type LinkedIssueRow,
  type RecheckLinkedIssueEdgeResult,
} from "./linked-issue-edge.ts";
import { decodeRow } from "./round-scope.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const [REPO, OTHER_REPO] = ["forge.example/test/checkout", "forge.example/other/checkout"];
const [GITLAB, GITHUB] = ["gitlab.example/team/sub/checkout", "github.com/team/example"];
const [BASE, HEAD, ALT, MOVED] = ["a", "b", "c", "d"].map((c) => c.repeat(40)) as [
  string,
  string,
  string,
  string,
];

type RowSpec = {
  readonly raw: Record<string, unknown>;
  readonly event: string;
  readonly base?: string | null | undefined;
  readonly head?: string | null | undefined;
  readonly digest?: string | null | undefined;
  readonly position?: number | undefined;
  readonly rawRef?: string | null | undefined;
  readonly eligibleReview?: boolean | undefined;
  readonly blocking?: boolean | undefined;
  readonly deriveFromRawLedger?: boolean | undefined;
};

type EvalSpec = {
  readonly op: "evaluate";
  readonly name: string;
  readonly prTarget: string;
  readonly prProject: string | null;
  readonly verifiedBase: string | null;
  readonly verifiedHead: string | null;
  readonly liveLinks: readonly string[] | null;
  readonly liveSource: string | null;
  readonly rows: readonly RowSpec[];
  readonly aliases?: Record<string, string> | undefined;
  readonly reader?: string | undefined;
  readonly current?: string | null | undefined;
};

type RecheckSpec = {
  readonly op: "recheck";
  readonly name: string;
  readonly initial: EvalSpec;
  readonly executionTarget: string | null;
  readonly executionBase: string | null;
  readonly executionHead: string | null;
  readonly executionLiveLinks: readonly string[] | null;
  readonly executionSource: string | null;
  readonly rows: readonly RowSpec[];
  readonly aliases?: Record<string, string> | undefined;
  readonly reader?: string | undefined;
  readonly current?: string | null | undefined;
};

type DiffCase = EvalSpec | RecheckSpec;

const PYTHON_ORACLE = String.raw`
import json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
c = core._sibling_module("orch_gate_contract")
issue_mod = core._sibling_module("orch_gate_identity_issue_edges")
scope_io = core._sibling_module("orch_identity_scope_io")

def build_row(spec):
    raw = spec["raw"]
    derived = core._refs.source_row(core, raw, position=spec.get("position", 0), digest=spec.get("digest"))
    blocking = scope_io._is_blocking_row(raw) if spec.get("deriveFromRawLedger") else bool(spec.get("blocking", False))
    eligible = scope_io._is_eligible_review_row(raw) if spec.get("deriveFromRawLedger") else bool(spec.get("eligibleReview", False))
    return issue_mod.LinkedIssueRow(
        row=derived, event=spec["event"], base=spec.get("base"), head=spec.get("head"),
        digest=spec.get("digest"), position=spec.get("position", 0), raw_ref=spec.get("rawRef"),
        eligible_review=eligible, blocking=blocking,
    )

def ser(res):
    e = res.edge
    edge = None if e is None else {
        "prTarget": e.pr_target, "issueTarget": e.issue_target, "authority": e.authority,
        "path": e.path, "issueItem": e.issue_item, "canonicalProject": e.canonical_project,
        "base": e.base, "head": e.head, "implementationDigest": e.implementation_digest,
        "reviewDigest": e.review_digest, "globalAlias": e.global_alias, "movesCapSpend": e.moves_cap_spend,
    }
    return {
        "granted": res.granted, "edge": edge,
        "identity": {"relation": res.identity.relation.value, "reason": res.identity.reason.name.lower()},
        "diagnostic": res.diagnostic.to_dict(), "reasonCode": res.reason_code,
        "possibleBlockers": list(res.possible_blockers), "hasPossibleBlockers": res.has_possible_blockers,
        "globalAlias": res.global_alias, "movesCapSpend": res.moves_cap_spend,
    }

def run_eval(s):
    return issue_mod.evaluate_linked_issue_edge(
        c, pr_target=s["prTarget"], pr_project=s["prProject"],
        verified_base=s["verifiedBase"], verified_head=s["verifiedHead"],
        live_links=s["liveLinks"], live_source=s["liveSource"],
        rows=[build_row(r) for r in s["rows"]], aliases=s.get("aliases"),
        reader=s.get("reader", "linked_issue"), current=s.get("current"),
    )

out = []
for case in json.load(sys.stdin):
    if case["op"] == "evaluate":
        out.append(ser(run_eval(case)))
    else:
        out.append(ser(issue_mod.recheck_linked_issue_edge(
            c, run_eval(case["initial"]),
            execution_target=case["executionTarget"], execution_base=case["executionBase"],
            execution_head=case["executionHead"], execution_live_links=case["executionLiveLinks"],
            execution_source=case["executionSource"], rows=[build_row(r) for r in case["rows"]],
            aliases=case.get("aliases"), reader=case.get("reader", "linked_issue_recheck"),
            current=case.get("current"),
        )))
print(json.dumps(out))
`;

function runPythonOracle(cases: readonly DiffCase[]): unknown[] {
  const scratch = mkdtempSync(join(tmpdir(), "ao-linked-issue-edge-"));
  try {
    const result = spawnSync("python3", ["-c", PYTHON_ORACLE], {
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
      maxBuffer: 32 * 1024 * 1024,
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as unknown[];
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
}

const BLOCKING_RESULTS = new Set(["findings", "blocking", "blocked", "fail", "failed", "redesign"]);

function rawRowBlocking(raw: Record<string, unknown>): boolean {
  if (raw.blocking === true) return true;
  if (typeof raw.result === "string" && BLOCKING_RESULTS.has(raw.result.toLowerCase())) return true;
  return Array.isArray(raw.findings) && raw.findings.length > 0;
}

function rawRowEligible(raw: Record<string, unknown>): boolean {
  if (raw.event !== "review-round" || raw.result !== "clean") return false;
  if (raw.is_foreign_clean === true || raw.foreign_clean === true || raw.dirty === true)
    return false;
  return !rawRowBlocking(raw);
}

function toTsRow(spec: RowSpec): LinkedIssueRow {
  const pyObj = pyJsonLoads(JSON.stringify(spec.raw)) as PyObject;
  const decoded: Decoded | undefined = decodeRow(pyObj);
  const derived = derive(pyObj, () => decoded, {
    position: spec.position ?? 0,
    digest: spec.digest ?? undefined,
  });
  return {
    row: derived,
    event: spec.event,
    base: spec.base,
    head: spec.head,
    digest: spec.digest,
    position: spec.position ?? 0,
    rawRef: spec.rawRef,
    eligibleReview:
      spec.deriveFromRawLedger === true ? rawRowEligible(spec.raw) : (spec.eligibleReview ?? false),
    blocking:
      spec.deriveFromRawLedger === true ? rawRowBlocking(spec.raw) : (spec.blocking ?? false),
  };
}

function serTs(res: EvaluateLinkedIssueEdgeResult | RecheckLinkedIssueEdgeResult) {
  const diag = res.diagnostic;
  const diagnostic: Record<string, string | null> = {
    reader: diag.reader,
    edge_kind: diag.edgeKind,
    digest: diag.digest,
    failed_component: diag.failedComponent,
    relation: diag.relation,
    reason: diag.reason,
    shadow: diag.shadow,
  };
  if (diag.current !== undefined) diagnostic.current = diag.current;
  return {
    granted: res.granted,
    edge: res.edge,
    identity: res.identity,
    diagnostic,
    reasonCode: res.reasonCode,
    possibleBlockers: [...res.possibleBlockers],
    hasPossibleBlockers: res.hasPossibleBlockers,
    globalAlias: res.globalAlias,
    movesCapSpend: res.movesCapSpend,
  };
}

function runTsEval(spec: EvalSpec): EvaluateLinkedIssueEdgeResult {
  return evaluateLinkedIssueEdge({
    prTarget: spec.prTarget,
    prProject: spec.prProject,
    verifiedBase: spec.verifiedBase,
    verifiedHead: spec.verifiedHead,
    liveLinks: spec.liveLinks,
    liveSource: classifyLiveSource(spec.liveSource),
    rows: spec.rows.map(toTsRow),
    aliases: spec.aliases !== undefined ? new Map(Object.entries(spec.aliases)) : undefined,
    reader: spec.reader,
    current: spec.current,
  });
}

function runTsCase(spec: DiffCase): unknown {
  if (spec.op === "evaluate") return serTs(runTsEval(spec));
  return serTs(
    recheckLinkedIssueEdge({
      initial: runTsEval(spec.initial),
      executionTarget: spec.executionTarget,
      executionBase: spec.executionBase,
      executionHead: spec.executionHead,
      executionLiveLinks: spec.executionLiveLinks,
      executionSource: classifyLiveSource(spec.executionSource),
      rows: spec.rows.map(toTsRow),
      aliases: spec.aliases !== undefined ? new Map(Object.entries(spec.aliases)) : undefined,
      reader: spec.reader,
      current: spec.current,
    }),
  );
}

function provenSpec(
  target: string,
  event: string,
  extra: Partial<RowSpec> & {
    project?: string;
    route?: string;
    kind?: string;
    ledgerFields?: Record<string, unknown>;
  } = {},
): RowSpec {
  const [repo = "", item = ""] = target.split("#");
  const slash = repo.indexOf("/");
  const [authority, repoPath] = [repo.slice(0, slash), repo.slice(slash + 1)];
  const kind = extra.kind ?? (authority === "github.com" ? "pr" : "issue");
  const proof: Record<string, string> = { fetch: repo };
  if (extra.route !== undefined) proof.route = extra.route;
  return {
    raw: {
      event,
      repo: extra.project ?? "checkout",
      ref: target,
      ref_identity: { version: 1, kind, authority, repo_path: repoPath, item_id: item, proof },
      ...extra.ledgerFields,
    },
    event,
    base: extra.base === undefined ? BASE : extra.base,
    head: extra.head === undefined ? HEAD : extra.head,
    digest: extra.digest === undefined ? `d-${event}` : extra.digest,
    position: extra.position ?? 0,
    rawRef: target,
    eligibleReview: extra.eligibleReview ?? event === "review-round",
    blocking: extra.blocking ?? false,
    deriveFromRawLedger: extra.deriveFromRawLedger,
  };
}

function legacySpec(
  ref: string,
  event: string,
  extra: Partial<RowSpec> & { project?: string } = {},
): RowSpec {
  return {
    raw: { event, repo: extra.project ?? "checkout", ref },
    event,
    base: extra.base === undefined ? BASE : extra.base,
    head: extra.head === undefined ? HEAD : extra.head,
    digest: extra.digest === undefined ? `d-leg-${event}` : extra.digest,
    position: extra.position ?? 0,
    rawRef: ref,
    eligibleReview: extra.eligibleReview ?? event === "review-round",
    blocking: extra.blocking ?? false,
    deriveFromRawLedger: extra.deriveFromRawLedger,
  };
}

void test("differential parity against Python orch_gate_identity_issue_edges.py across positive, negative, spelling, blocker, and recheck matrices", () => {
  const [i17, i18] = [`${REPO}#17`, `${REPO}#18`];
  const impl17 = provenSpec(i17, "implementation", { digest: "d-i17", position: 1 });
  const rev17 = provenSpec(i17, "review-round", { digest: "d-r17", position: 2 });
  const validInitial: EvalSpec = {
    op: "evaluate",
    name: "valid live link",
    prTarget: `${REPO}#41`,
    prProject: "checkout",
    verifiedBase: BASE,
    verifiedHead: HEAD,
    liveLinks: [i17],
    liveSource: "adapter",
    rows: [impl17, rev17],
  };
  const blk = (digest: string, ledgerFields: Record<string, unknown>) =>
    provenSpec(i17, "review-round", {
      head: ALT,
      digest,
      deriveFromRawLedger: true,
      ledgerFields,
    });
  const blockerFlag = blk("d-blk-flag", { result: "clean", blocking: true });
  const blockerFindings = blk("d-blk-findings", { result: "clean", findings: ["F1"] });
  const blockerResult = blk("d-blk-result", { result: "REDESIGN" });
  const blockerKelvin = blk("d-blk-kelvin", { result: "BLOC\u212aED" });
  const recheckBase = {
    op: "recheck" as const,
    initial: validInitial,
    executionTarget: `${REPO}#41`,
    executionBase: BASE,
    executionHead: HEAD,
    executionLiveLinks: [i17],
    executionSource: "adapter",
    rows: [impl17, rev17],
  };

  const cases: DiffCase[] = [
    validInitial,
    {
      ...validInitial,
      name: "port-443 normalization and duplicate policy-key links",
      prTarget: "forge.example:443/test/checkout#41",
      liveLinks: ["forge.example:443/test/checkout#17", i17],
    },
    {
      op: "evaluate",
      name: "legacy flattened github URL with uppercase path and alias",
      prTarget: `${GITHUB}#41`,
      prProject: "old-checkout",
      verifiedBase: BASE,
      verifiedHead: HEAD,
      liveLinks: [`${GITHUB}#17`],
      liveSource: "github",
      aliases: { "old-checkout": "checkout" },
      rows: [
        legacySpec("https:-github.com-Team-Example-issues-17", "implementation", {
          project: "checkout",
          digest: "d-gh-i",
        }),
        legacySpec("http:-github.com-TEAM-EXAMPLE-issues-17", "review-round", {
          project: "old-checkout",
          digest: "d-gh-r",
        }),
      ],
    },
    {
      op: "evaluate",
      name: "legacy flattened gitlab /-/issues URL and full web URL",
      prTarget: `${GITLAB}#41`,
      prProject: "checkout",
      verifiedBase: BASE,
      verifiedHead: HEAD,
      liveLinks: [`${GITLAB}#17`],
      liveSource: "adapter",
      rows: [
        legacySpec("https:-gitlab.example-team-sub-checkout-issues-17", "implementation", {
          digest: "d-gl-i",
        }),
        legacySpec("https://gitlab.example/team/sub/checkout/-/issues/17", "review-round", {
          digest: "d-gl-r",
        }),
      ],
    },
    {
      op: "evaluate",
      name: "gitlab merge_requests route rejected for issue",
      prTarget: `${GITLAB}#41`,
      prProject: "checkout",
      verifiedBase: BASE,
      verifiedHead: HEAD,
      liveLinks: [`${GITLAB}#17`],
      liveSource: "adapter",
      rows: [
        provenSpec(`${GITLAB}#17`, "implementation", {
          digest: "d-mr-i",
          kind: "pr",
          route: "merge_requests",
        }),
        provenSpec(`${GITLAB}#17`, "review-round", {
          digest: "d-mr-r",
          kind: "pr",
          route: "merge_requests",
        }),
      ],
    },
    {
      ...validInitial,
      name: "case-sensitive non-github flattened rejected",
      rows: [
        legacySpec("https:-forge.example-Test-Checkout-issues-17", "implementation", {
          digest: "d-ci",
        }),
        legacySpec("https:-forge.example-Test-Checkout-issues-17", "review-round", {
          digest: "d-cr",
        }),
      ],
    },
    {
      ...validInitial,
      name: "blocking rows across ranges via blocking flag, findings list, and result strings",
      rows: [impl17, rev17, blockerFlag, blockerFindings, blockerResult, blockerKelvin],
    },
    { ...validInitial, name: "cross-repo link", liveLinks: [`${OTHER_REPO}#17`] },
    { ...validInitial, name: "self-link", liveLinks: [`${REPO}#41`] },
    {
      ...validInitial,
      name: "multiple links preserve blockers from all plausible links",
      liveLinks: [i17, i18],
      rows: [
        impl17,
        rev17,
        provenSpec(i18, "review-round", {
          head: ALT,
          digest: "d-blk18",
          blocking: true,
          eligibleReview: false,
        }),
      ],
    },
    {
      ...validInitial,
      name: "malformed link beside valid link still collects blockers",
      liveLinks: [i17, "not-a-target"],
      rows: [blockerFlag],
    },
    {
      ...validInitial,
      name: "stale live_source",
      liveSource: "forge_state",
      rows: [impl17, rev17, blockerFlag],
    },
    {
      ...validInitial,
      name: "missing live_source",
      liveSource: null,
      rows: [impl17, rev17, blockerFlag],
    },
    { ...validInitial, name: "missing link empty list", liveLinks: [] },
    { ...validInitial, name: "missing link null", liveLinks: null },
    { ...validInitial, name: "invalid pr target", prTarget: "not-a-pr" },
    { ...validInitial, name: "missing project", prProject: null },
    { ...validInitial, name: "invalid range equal sha", verifiedHead: BASE },
    {
      ...validInitial,
      name: "ambiguous none-digest reviews",
      rows: [
        provenSpec(i17, "implementation", { digest: null, position: 0 }),
        provenSpec(i17, "review-round", { digest: null, position: 1 }),
        provenSpec(i17, "review-round", { digest: null, position: 1 }),
      ],
    },
    { ...recheckBase, name: "recheck unchanged remains granted" },
    {
      ...recheckBase,
      name: "recheck range drift preserves blockers",
      executionHead: MOVED,
      rows: [impl17, rev17, blockerResult],
    },
    { ...recheckBase, name: "recheck target drift null target", executionTarget: null },
    {
      ...recheckBase,
      name: "recheck link removed keeps initial issue blocker",
      executionLiveLinks: [],
      rows: [impl17, rev17, blockerFindings],
    },
    {
      ...recheckBase,
      name: "recheck link changed keeps initial and new blockers",
      executionLiveLinks: [i18],
      rows: [
        impl17,
        rev17,
        blockerFlag,
        provenSpec(i18, "review-round", {
          head: ALT,
          digest: "d-blk18",
          blocking: true,
          eligibleReview: false,
        }),
      ],
    },
    {
      ...recheckBase,
      name: "recheck stale execution source",
      executionSource: "forge_state",
      rows: [impl17, rev17, blockerFlag],
    },
    {
      ...recheckBase,
      name: "recheck initial ungranted with blockers",
      initial: { ...validInitial, liveSource: "forge_state", rows: [impl17, rev17, blockerFlag] },
    },
  ];

  const expected = runPythonOracle(cases);
  assert.equal(expected.length, cases.length);
  for (const [idx, spec] of cases.entries()) {
    assert.deepEqual(runTsCase(spec), expected[idx], `case[${idx}] ${spec.name}`);
  }
});
