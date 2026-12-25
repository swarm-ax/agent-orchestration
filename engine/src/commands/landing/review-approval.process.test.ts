// Differential tests for B7a P7a against real Python (orch_landing_check, orch_landing_policy,
// orch_review_verification, orch_ledger) using isolated temp HOME and real temp ledger files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import fc from "fast-check";

import { parseYaml } from "../../core/yaml.ts";
import type { YamlMap } from "../../core/yaml.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import type { Catalog } from "../../reviewer-selection/entry.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import { PyOSError, PyValueError } from "./forge/errors.ts";
import { repoAliases } from "./identity.ts";
import { landingReviewApproval } from "./review-approval.ts";
import type { ApprovalPorts } from "./review-approval.ts";
import { readLedgerAttempt, statusDigest, validAttestation } from "./review-attestation.ts";
import {
  applicableApprovals,
  reviewExceptionMatches,
  validWaiver,
} from "./review-exceptions.ts";
import {
  landingReceipt,
  readImplementationReceipt,
  readScopeRows,
} from "./review-receipt.ts";

const ROOT = resolve(fileURLToPath(new URL("../../../../", import.meta.url)));
const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);
const OLD_BASE = "3".repeat(40);
const OLD_HEAD = "4".repeat(40);
const NOW = { ms: Date.UTC(2026, 11, 24, 12, 0), offsetMinutes: 0 };

const CATALOG_YAML = `
models:
  - id: alpha-one
    family: alpha
    provider: prov-a
    rating: 60
    scores: { high: 60 }
  - id: alpha-two
    family: alpha
    provider: prov-a
    rating: 55
    scores: { high: 55 }
  - id: beta-one
    family: beta
    provider: prov-b
    rating: 62
    scores: { high: 62 }
  - id: orphan-one
    provider: prov-c
    rating: 50
    scores: { high: 50 }
`;

const ORACLE = String.raw`
import argparse, contextlib, datetime, io, json, os, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
lp = orch._sibling_module("orch_landing_policy")
rv = orch._sibling_module("orch_review_verification")
NOW = datetime.datetime(2026, 12, 24, 12, 0, tzinfo=datetime.timezone.utc)

def make_ns(d):
    ns = argparse.Namespace(
        ref=None, risk="low", repo=None, repo_name=None, base=None, head=None, available=None,
        ledger=None, assets=None, catalog=None, now=None, adapter=None, forge_state=None,
        target=None, write_receipt=None, merge_method=None, attestation=None, operation=None,
        receipt=None, current_harness=None, review_discovery=None,
    )
    for k, v in d.items():
        setattr(ns, k, v)
    return ns

class Gate:
    def __init__(self, inputs):
        self.inputs = dict(inputs)
        self.calls = []
        self.last_reason = None
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason
        self.calls.append([reason, action, record])
        return 3

def op_exceptions(c):
    row = c["row"]
    v = bool(rv.valid_waiver(core, row))
    app = rv.applicable_approvals(c["approvals"], c["inputs"])
    m = bool(lc._review_exception_matches(
        core, c["match_row"], c["repo"], set(c["refs"]), c["aliases"], c["base"], c["head"]
    )) if c.get("match_row") is not None else None
    return [v, app, m]

def op_attestation(c):
    a = make_ns(c["a"])
    cat = core.load_catalog_with_local(c["catalog"], c["assets_path"])
    item = core.ForgeItem(c["item"]["repo"], c["item"]["itemId"]) if c.get("item") else None
    res = lc._valid_attestation(
        core, a, c["evidence"], c["signal"], c["policy"], c["assets"], cat,
        c["assets_path"], c["repo"], c["review"], c["head"], item=item, same_family=c.get("same_family"),
    )
    return res

def op_receipt(c):
    a = make_ns(c["a"])
    cat = core.load_catalog_with_local(c["catalog"], c["assets_path"])
    out = []
    try:
        res = lc._landing_receipt(
            core, a, c["repo"], c["ref"], c["ledger"], c["aliases"], cat, c["assets"],
            c["options"], c["rows"], c["ready"], c["head"], c["required"], c["signal"],
            c["available"], approvals=c["approvals"], legacy_item=c.get("legacy_item"),
            legacy=c["legacy"], chain=c.get("chain"), explicit_cross_family=c["explicit"],
            now=NOW, emit=lambda line: out.append(line),
        )
        return ["ok", res, out]
    except ValueError as exc:
        return ["ValueError", str(exc), out]

def op_approval(c):
    a = make_ns(c["a"])
    replay = make_ns(c["replay"])
    gate = Gate(c["gate_inputs"])
    item = core.ForgeItem(c["item"]["repo"], c["item"]["itemId"]) if c.get("item") else None
    preflight = argparse.Namespace(
        gate=gate, item=item, assets_path=c["assets_path"], catalog_path=c["catalog"],
        repo_dir=c["repo_dir"], replay=replay, clearing=c["clearing"],
    )
    pol = argparse.Namespace(
        assets=c["assets"], approval_assets=c["approval_assets"], raw_assets=c["approval_assets"],
        signal=c["signal"], required=c["required"], parsed=c["parsed"], options=c["options"],
        attestation=c["attestation"], repo=c["repo"], ref=c["ref"], aliases=c["aliases"],
        ledger_path=c["ledger"], names=set(c["names"]), legacy_item=c.get("legacy_item"), now=NOW,
    )
    ev = argparse.Namespace(
        available=c["available"], catalog=None, ready=c["ready"], rows=c["rows"],
        rebase_errors={int(k): v for k, v in c["rebase_errors"].items()}, head=c["head"],
        chain=c.get("chain"),
    )
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        res = lc._landing_review_approval(core, a, preflight, pol, ev, c.get("cap_recovery"))
    lines = buf.getvalue().splitlines()
    if isinstance(res, int):
        return ["stop", res, gate.calls, lines, vars(a).get("_landing_recovery")]
    return [
        "ok",
        len(res.attested),
        res.qualifying,
        len(res.ready),
        lines,
    ]

OPS = {"exc": op_exceptions, "att": op_attestation, "rec": op_receipt, "app": op_approval}
print(json.dumps([OPS[kind](payload) for kind, payload in json.load(sys.stdin)]))
`;

function toYamlMap(obj: unknown): YamlMap {
  return parseYaml(JSON.stringify(obj)) as YamlMap;
}

function runOracle(home: string, ops: readonly (readonly [string, unknown])[]): unknown[] {
  const res = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    input: JSON.stringify(ops),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: home,
      TMPDIR: "/dev/shm",
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
      AGENT_ORCHESTRATION_LEDGER: join(home, "ledger.jsonl"),
    },
  });
  assert.equal(res.status, 0, `python oracle failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as unknown[];
}

function writeJsonl(path: string, rows: readonly Row[]): void {
  writeFileSync(path, rows.map((row) => JSON.stringify(row)).join("\n") + "\n", "utf8");
}

function makeReview(extra: Row = {}): Row {
  return {
    event: "review-round",
    repo: "repo-x",
    ref: "PR-7",
    base: BASE,
    head: HEAD,
    dirty: false,
    role: "reviewer",
    provider: "prov-b",
    model: "beta-one",
    effort: "high",
    family: "beta",
    implementer: "alpha-one",
    author_family: "alpha",
    relation: "cross-family",
    run_id: "rev-run-1",
    result: "clean",
    evidence: ["https://example.test/rev-1"],
    report: "https://example.test/report-1",
    ...extra,
  };
}

test("B7a P7a differential parity against real Python oracle", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? tmpdir(), "ao-p7a-diff-"));
  try {
    const home = join(dir, "home");
    const catPath = join(dir, "catalog.yaml");
    const assetsPath = join(dir, "assets.yaml");
    const ledgerOk = join(dir, "ledger-ok.jsonl");
    const ledgerEmpty = join(dir, "ledger-empty.jsonl");
    const ledgerCap = join(dir, "ledger-cap.jsonl");
    const ledgerMissing = join(dir, "no-such-dir", "missing.jsonl");

    writeFileSync(catPath, CATALOG_YAML, "utf8");
    writeFileSync(assetsPath, "providers: []\n", "utf8");
    const authorRow: Row = {
      event: "implementation",
      repo: "repo-x",
      ref: "PR-7",
      base: BASE,
      head: HEAD,
      role: "implementer",
      provider: "prov-a",
      model: "alpha-one",
      effort: "high",
      family: "alpha",
    };
    const itemAuthor: Row = { ...authorRow, ref: "github.com/org/repo#7" };
    writeJsonl(ledgerOk, [
      authorRow,
      itemAuthor,
      { event: "select", repo: "repo-x", ref: "PR-7", role: "implementer", effective: "prov-a:alpha-one@high" },
      { event: "select", repo: "repo-x", ref: "PR-7", role: "reviewer", effective: "prov-b:beta-one@high" },
      {
        event: "select",
        repo: "repo-x",
        ref: "github.com/org/repo#7",
        role: "implementer",
        effective: "prov-a:alpha-one@high",
      },
      {
        event: "select",
        repo: "repo-x",
        ref: "github.com/org/repo#7",
        role: "reviewer",
        effective: "prov-b:beta-one@high",
      },
    ]);
    writeJsonl(ledgerEmpty, []);
    writeJsonl(ledgerCap, [
      { ...authorRow, ref: "pr-7", base: OLD_BASE, head: OLD_HEAD },
    ]);

    const catalog = loadCatalog(catPath, assetsPath);
    const ops: [string, unknown][] = [];

    // 1. Seeded exceptions matrix (200 cases).
    const excCases = fc.sample(
      fc.record({
        repo: fc.constantFrom("repo-x", "old-repo", "..", "bad repo", ""),
        ref: fc.constantFrom("PR-7", "org/repo#7", "github.com/org/repo#7", "bad ref", "https://github.com/org/repo/pull/7"),
        base: fc.constantFrom(BASE, HEAD, BASE.toUpperCase(), "short"),
        head: fc.constantFrom(HEAD, BASE, "1234"),
        approval: fc.constantFrom("https://example.test/ok", "http://ok/x", "not-url", ""),
        ver: fc.constantFrom(undefined, ["ci:unit"], [], ["dup", "dup"], ["bad,item"]),
        extra: fc.boolean(),
      }),
      { seed: 617071, numRuns: 200 },
    );
    for (const c of excCases) {
      const row: Record<string, unknown> = {
        repo: c.repo,
        ref: c.ref,
        base: c.base,
        head: c.head,
        approval: c.approval,
        ...(c.ver === undefined ? {} : { verification: c.ver }),
        ...(c.extra ? { extra: 1 } : {}),
      };
      const matchRow: Row = { repo: c.repo, ref: c.ref, base: c.base, head: c.head, approval: c.approval };
      ops.push([
        "exc",
        {
          row,
          approvals: [row, { ...matchRow, verification: ["ci:unit"] }],
          inputs: { waived_verification: { waiver: { ...matchRow, verification: ["ci:unit"] } } },
          match_row: matchRow,
          repo: "repo-x",
          refs: ["PR-7", "github.com/org/repo#7"],
          aliases: { "old-repo": "repo-x" },
          base: BASE,
          head: HEAD,
        },
      ]);
    }

    // 2. Attestation cases (cross-family, same-family, orchestrator, status v2, bad head/target/ledger).
    const assetsObj = {
      providers: [
        { id: "prov-a", models: ["alpha-one", "alpha-two"] },
        { id: "prov-b", models: ["beta-one"] },
      ],
    };
    const reviewCross = makeReview();
    const digest = statusDigest(reviewCross, null);
    const statusSig = "status:review/cross-family/7";
    const attCases: Record<string, unknown>[] = [
      {
        a: { ledger: ledgerOk },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        review: reviewCross,
        head: HEAD,
        signal: "label:reviewed",
        policy: {},
        item: null,
        same_family: null,
        evidence: {
          signal: "label:reviewed",
          head: HEAD,
          run_id: "rev-run-1",
          provider: "prov-b",
          model: "beta-one",
          posted_by: "reviewer",
          author_run_id: "rev-run-1",
        },
      },
      {
        a: { ledger: ledgerOk },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        review: reviewCross,
        head: HEAD,
        signal: "label:reviewed",
        policy: { "Review-attest": "orchestrator-with-run-id" },
        item: null,
        same_family: null,
        evidence: {
          signal: "label:reviewed",
          head: HEAD,
          run_id: "rev-run-1",
          provider: "prov-b",
          model: "beta-one",
          posted_by: "orchestrator",
          report: "https://example.test/report-1",
        },
      },
      {
        a: { ledger: ledgerOk },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        review: reviewCross,
        head: HEAD,
        signal: statusSig,
        policy: {},
        item: { repo: "github.com/org/repo", itemId: "7" },
        same_family: null,
        evidence: {
          signal: statusSig,
          target: "github.com/org/repo#7",
          head: HEAD,
          run_id: "rev-run-1",
          provider: "prov-b",
          model: "beta-one",
          posted_by: "reviewer",
          author_run_id: "rev-run-1",
          statuses: [
            {
              context: "review/cross-family/7",
              head: HEAD,
              state: "success",
              producer: "reviewer",
              run_id: "rev-run-1",
              description: `v2 review=${digest}`,
            },
          ],
        },
      },
      {
        a: { ledger: ledgerMissing },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        review: reviewCross,
        head: HEAD,
        signal: "label:reviewed",
        policy: {},
        item: null,
        same_family: null,
        evidence: {
          signal: "label:reviewed",
          head: HEAD,
          run_id: "rev-run-1",
          provider: "prov-b",
          model: "beta-one",
          posted_by: "reviewer",
          author_run_id: "rev-run-1",
        },
      },
    ];
    for (const c of attCases) ops.push(["att", c]);

    // 3. Receipt cases (qualifying, exception, missing author, available/quota errors, cap_source).
    const optsBase = {
      cross_family_high_risk: true,
      scoped_cross_family_requirement: null,
      allow_authorized_exception: true,
    };
    const recCases: Record<string, unknown>[] = [
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        ref: "PR-7",
        ledger: ledgerOk,
        aliases: {},
        options: optsBase,
        rows: [reviewCross],
        ready: [reviewCross],
        head: HEAD,
        required: true,
        signal: "none",
        available: null,
        approvals: [],
        legacy: true,
        explicit: false,
      },
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        ref: "PR-7",
        ledger: ledgerOk,
        aliases: {},
        options: optsBase,
        rows: [],
        ready: [],
        head: HEAD,
        required: true,
        signal: "none",
        available: ["prov-a:alpha-one"],
        approvals: [{ repo: "repo-x", ref: "PR-7", base: BASE, head: HEAD, approval: "https://example.test/w1" }],
        legacy: true,
        explicit: false,
      },
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        ref: "PR-7",
        ledger: ledgerOk,
        aliases: {},
        options: { ...optsBase, cross_family_high_risk: "strict", allow_authorized_exception: false },
        rows: [],
        ready: [],
        head: HEAD,
        required: true,
        signal: "none",
        available: ["prov-a:alpha-one", "prov-b:beta-one"],
        approvals: [],
        legacy: true,
        explicit: true,
      },
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high", cap_source: [OLD_BASE, OLD_HEAD] },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        ref: "PR-7",
        ledger: ledgerCap,
        aliases: {},
        options: optsBase,
        rows: [],
        ready: [],
        head: HEAD,
        required: true,
        signal: "none",
        available: null,
        approvals: [],
        legacy: true,
        explicit: true,
      },
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "low" },
        catalog: catPath,
        assets_path: assetsPath,
        assets: assetsObj,
        repo: "repo-x",
        ref: "PR-7",
        ledger: ledgerEmpty,
        aliases: {},
        options: optsBase,
        rows: [],
        ready: [],
        head: HEAD,
        required: false,
        signal: "none",
        available: null,
        approvals: [],
        legacy: true,
        explicit: false,
      },
    ];
    for (const c of recCases) ops.push(["rec", c]);

    // 4. Full `_landing_review_approval` cases.
    const appCases: Record<string, unknown>[] = [
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
        replay: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
        repo_dir: dir,
        assets_path: assetsPath,
        catalog: catPath,
        clearing: false,
        item: null,
        gate_inputs: {},
        assets: assetsObj,
        approval_assets: assetsObj,
        signal: "none",
        attestation: {},
        required: true,
        parsed: {},
        options: optsBase,
        repo: "repo-x",
        ref: "PR-7",
        aliases: {},
        ledger: ledgerOk,
        names: ["repo-x"],
        available: null,
        rows: [reviewCross],
        ready: [reviewCross],
        rebase_errors: {},
        head: HEAD,
      },
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high", operation: "merge" },
        replay: { base: BASE, head: HEAD, ref: "PR-7", risk: "high", operation: "merge" },
        repo_dir: dir,
        assets_path: assetsPath,
        catalog: catPath,
        clearing: false,
        item: null,
        gate_inputs: {},
        assets: assetsObj,
        approval_assets: assetsObj,
        signal: "none",
        attestation: {},
        required: true,
        parsed: {},
        options: optsBase,
        repo: "repo-x",
        ref: "PR-7",
        aliases: {},
        ledger: ledgerEmpty,
        names: ["repo-x"],
        available: null,
        rows: [],
        ready: [],
        rebase_errors: {},
        head: HEAD,
      },
      {
        a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
        replay: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" },
        repo_dir: dir,
        assets_path: assetsPath,
        catalog: catPath,
        clearing: false,
        item: null,
        gate_inputs: {},
        assets: assetsObj,
        approval_assets: assetsObj,
        signal: "label:reviewed",
        attestation: {},
        required: true,
        parsed: {},
        options: optsBase,
        repo: "repo-x",
        ref: "PR-7",
        aliases: {},
        ledger: ledgerOk,
        names: ["repo-x"],
        available: null,
        rows: [reviewCross],
        ready: [reviewCross],
        rebase_errors: {},
        head: HEAD,
      },
    ];
    for (const c of appCases) ops.push(["app", c]);

    const expected = runOracle(home, ops);
    assert.equal(expected.length, ops.length);

    let index = 0;
    for (const [kind, raw] of ops) {
      const py = expected[index++];
      const c = raw as Record<string, unknown>;
      if (kind === "exc") {
        const waived = (c.inputs as Row).waived_verification;
        const got = [
          validWaiver(c.row),
          applicableApprovals(c.approvals, waived) ?? null,
          reviewExceptionMatches(
            c.match_row as Row,
            c.repo as string,
            new Set(c.refs as string[]),
            new Map(Object.entries(c.aliases as Record<string, string>)),
            c.base,
            c.head as string,
          ),
        ];
        assert.deepEqual(got, py, `exc case ${index}`);
      } else if (kind === "att") {
        const ledger = (c.a as Row).ledger as string;
        const got = validAttestation(
          {
            evidence: c.evidence as Row,
            signal: c.signal as string,
            policy: c.policy as Row,
            assets: toYamlMap(c.assets),
            catalog,
            repo: c.repo as string | null,
            review: c.review as Row,
            head: c.head as string,
            item: (c.item as { repo: string; itemId: string } | null) ?? null,
            sameFamily: c.same_family,
          },
          {
            ledgerAttempt: (repo, ref, role, aliases) =>
              readLedgerAttempt(ledger, repo, ref, role, aliases),
          },
        );
        assert.deepEqual(got, py, `att case ${index}`);
      } else if (kind === "rec") {
        const out: string[] = [];
        const aliases = new Map(Object.entries(c.aliases as Record<string, string>));
        let got: unknown;
        try {
          const res = landingReceipt(
            {
              a: c.a as Row,
              repo: c.repo as string | null,
              ref: c.ref as string,
              aliases,
              catalog,
              assets: toYamlMap(c.assets),
              options: c.options as Row,
              rows: c.rows as Row[],
              ready: c.ready as Row[],
              head: c.head as string,
              required: c.required as boolean,
              signal: c.signal as string,
              available: (c.available as string[] | null) ?? null,
              approvals: c.approvals,
              legacyItem: (c.legacy_item as { repo: string; ref: string } | null) ?? null,
              legacy: c.legacy as boolean,
              chain: (c.chain as Row | null) ?? null,
              explicitCrossFamily: c.explicit as boolean,
              now: NOW,
            },
            {
              implementationReceipt: (base, head, useCap) =>
                readImplementationReceipt(
                  c.ledger as string,
                  c.repo as string | null,
                  c.ref as string,
                  aliases,
                  base,
                  head,
                  c.legacy as boolean,
                  useCap,
                ),
              scopeRows: (_base, _head, useCap) =>
                readScopeRows(
                  c.ledger as string,
                  c.repo as string | null,
                  c.ref as string,
                  aliases,
                  null,
                  c.legacy as boolean,
                  useCap,
                ),
              emit: (line) => out.push(line),
            },
          );
          got = ["ok", res, out];
        } catch (err) {
          if (err instanceof PyValueError) got = ["ValueError", err.message, out];
          else throw err;
        }
        assert.deepEqual(got, py, `rec case ${index}`);
      } else if (kind === "app") {
        const out: string[] = [];
        const aliases = repoAliases(toYamlMap(c.assets));
        const ledger = c.ledger as string;
        const ports: ApprovalPorts = {
          loadCatalog: (cp, ap, optional) => {
            try {
              return loadCatalog(cp, ap);
            } catch (err) {
              if (err instanceof Defer && optional) return new Map([["models", []]]) as Catalog;
              throw new PyOSError("catalog");
            }
          },
          attestation: {
            ledgerAttempt: (repo, ref, role, al) => readLedgerAttempt(ledger, repo, ref, role, al),
          },
          receipt: {
            implementationReceipt: (base, head, useCap) =>
              readImplementationReceipt(
                ledger,
                c.repo as string | null,
                c.ref as string,
                aliases,
                base,
                head,
                c.item === null,
                useCap,
              ),
            scopeRows: (_base, _head, useCap) =>
              readScopeRows(
                ledger,
                c.repo as string | null,
                c.ref as string,
                aliases,
                null,
                c.item === null,
                useCap,
              ),
            emit: (line) => out.push(line),
          },
          scopeRowsForAttestation: () =>
            readScopeRows(
              ledger,
              c.repo as string | null,
              c.ref as string,
              aliases,
              new Set(c.names as string[]),
              c.item === null,
              false,
            ),
        };
        const res = landingReviewApproval(
          {
            a: c.a as Row,
            replay: c.replay as Row,
            repoDir: c.repo_dir as string,
            assetsPath: c.assets_path as string,
            catalogPath: c.catalog as string,
            clearing: c.clearing as boolean,
            item: (c.item as { repo: string; itemId: string } | null) ?? null,
            gateInputs: c.gate_inputs as Row,
            policy: {
              parsed: c.parsed as Row,
              assets: toYamlMap(c.assets),
              approvalAssets: toYamlMap(c.approval_assets),
              signal: c.signal as string,
              attestation: c.attestation as Row,
              ref: c.ref as string,
              now: NOW,
              aliases,
              repo: c.repo as string | null,
              names: new Set(c.names as string[]),
              legacyItem: (c.legacy_item as { repo: string; ref: string } | null) ?? null,
              options: c.options as Row,
              required: c.required as boolean,
            },
            evidence: {
              available: (c.available as string[] | null) ?? null,
              catalog: null,
              rebaseErrors: new Set(Object.keys(c.rebase_errors as Row).map(Number)),
              rows: c.rows as Row[],
              head: c.head as string,
              ready: c.ready as Row[],
              chain: (c.chain as Row | null) ?? null,
            },
            capRecovery: (c.cap_recovery as string | null) ?? null,
          },
          ports,
        );
        const pyTuple = py as unknown[];
        if ("rc" in res) {
          assert.equal(pyTuple[0], "stop", `app case ${index}`);
          assert.equal(res.rc, pyTuple[1], `app case ${index} rc`);
          const pyGateCalls = pyTuple[2] as [string, string | null, boolean][];
          assert.equal(res.recorded, pyGateCalls[0]?.[0] ?? null, `app case ${index} recorded`);
          const pyLines = pyTuple[3] as string[];
          const expectedAction =
            pyGateCalls[0]?.[1] ??
            pyLines.find((line) => line.startsWith("action: "))?.slice("action: ".length) ??
            null;
          assert.equal(res.action, expectedAction, `app case ${index} action`);
          assert.equal(res.recovery ?? null, pyTuple[4] ?? null, `app case ${index} recovery`);
        } else {
          assert.deepEqual(["ok", res.attested.size, res.qualifying, res.ready.length, out], py, `app case ${index}`);
        }
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
