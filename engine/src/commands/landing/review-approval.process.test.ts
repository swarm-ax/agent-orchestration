// Differential tests for B7a P7a (`_landing_receipt`, `_landing_review_approval`) against Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { PyOSError, PyValueError } from "./forge/errors.ts";
import {
  landingReceipt,
  landingReviewApproval,
  type ApprovalPolicy,
  type ApprovalPorts,
} from "./review-approval.ts";

type Row = Readonly<Record<string, unknown>>;

const ROOT = resolve(import.meta.dirname, "../../../..");
const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);
const OLD_BASE = "3".repeat(40);
const OLD_HEAD = "4".repeat(40);
const NOW = { ms: Date.UTC(2026, 11, 24, 12, 0), offsetMinutes: 0 };

const CATALOG_YAML = [
  "models:",
  "  - { id: alpha-one, family: alpha, provider: prov-a, rating: 60, scores: { high: 60 } }",
  "  - { id: alpha-two, family: alpha, provider: prov-a, rating: 55, scores: { high: 55 } }",
  "  - { id: beta-one, family: beta, provider: prov-b, rating: 62, scores: { high: 62 } }",
  "  - { id: beta-extra, family: beta, provider: prov-b, cost: emergency, rating: 62, scores: { high: 62 } }",
  "  - { id: orphan-one, provider: prov-c, rating: 50, scores: { high: 50 } }",
].join("\n");

const ORACLE = String.raw`
import argparse, contextlib, datetime, io, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch, orch_harness
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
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
        self.inputs, self.calls, self.last_reason = dict(inputs), [], None
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason
        self.calls.append([reason, action])
        return 3

def op_receipt(c):
    a, cat, rows = make_ns(c["a"]), core.load_catalog_with_local(c["catalog"], c["assets_path"]), c["rows"]
    ready, out = [rows[i] for i in c["ready_idx"]], []
    try:
        res = lc._landing_receipt(
            core, a, c["repo"], c["ref"], c["ledger"], c["aliases"], cat, orch_harness.effective_assets(c["assets"], None),
            c["options"], rows, ready, c["head"], c["required"], c["signal"],
            c["available"], approvals=c["approvals"], legacy_item=c.get("legacy_item"),
            legacy=c["legacy"], chain=c.get("chain"), explicit_cross_family=c["explicit"],
            now=NOW, emit=lambda line: out.append(line),
        )
        return ["ok", res, out]
    except ValueError as exc:
        return ["ValueError", str(exc), out]

def op_approval(c):
    a, replay, gate = make_ns(c["a"]), make_ns(c["replay"]), Gate(c["gate_inputs"])
    item = core.ForgeItem(c["item"]["repo"], c["item"]["itemId"]) if c.get("item") else None
    pre = argparse.Namespace(
        gate=gate, item=item, assets_path=c["assets_path"], catalog_path=c["catalog"],
        repo_dir=c["repo_dir"], replay=replay, clearing=c["clearing"],
    )
    pol = argparse.Namespace(
        assets=c["assets"], approval_assets=c["approval_assets"], raw_assets=c["approval_assets"],
        signal=c["signal"], required=c["required"], parsed=c["parsed"], options=c["options"],
        attestation=c["attestation"], repo=c["repo"], ref=c["ref"], aliases=c["aliases"],
        ledger_path=c["ledger"], names=set(c["names"]), legacy_item=c.get("legacy_item"), now=NOW,
    )
    rows = c["rows"]
    ev = argparse.Namespace(
        available=c["available"], catalog=None, ready=[rows[i] for i in c["ready_idx"]], rows=rows,
        rebase_errors={int(k): v for k, v in c["rebase_errors"].items()}, head=c["head"], chain=c.get("chain"),
    )
    buf = io.StringIO()
    with contextlib.redirect_stdout(buf):
        res = lc._landing_review_approval(core, a, pre, pol, ev, c.get("cap_recovery"))
    lines = buf.getvalue().splitlines()
    if isinstance(res, int):
        act = gate.calls[-1][1] if gate.calls and gate.calls[-1][1] is not None else (
            lines[-1].removeprefix("action: ") if lines and lines[-1].startswith("action: ") else None
        )
        return ["stop", res, gate.last_reason, act, vars(a).get("_landing_recovery")]
    return ["ok", len(res.attested), res.qualifying, len(res.ready), lines]

OPS = {"rec": op_receipt, "app": op_approval}
print(json.dumps([OPS[kind](payload) for kind, payload in json.load(sys.stdin)]))
`;

const toYamlMap = (obj: unknown): YamlMap => parseYaml(JSON.stringify(obj)) as YamlMap;
const aliasOf = (repo: unknown, aliases: ReadonlyMap<string, string>) =>
  typeof repo === "string" ? (aliases.get(repo) ?? repo) : repo;

function readJsonl(path: string): Row[] {
  try {
    return readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as Row);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw new PyOSError(String(err));
  }
}

function readImpl(
  path: string,
  repo: string | null,
  ref: string,
  aliases: ReadonlyMap<string, string>,
  base: unknown,
  head: unknown,
  useCap: boolean,
): Row {
  const key = (v: unknown) => (useCap && typeof v === "string" ? v.toLowerCase() : v);
  let found: Row = {};
  for (const r of readJsonl(path)) {
    if (r.event === "implementation" && aliasOf(r.repo, aliases) === repo) {
      if (key(r.ref) === key(ref) && r.base === base && r.head === head) found = r;
    }
  }
  return found;
}

function readAttempt(
  path: string,
  repo: string | null,
  ref: unknown,
  role: "reviewer" | "implementer",
  aliases: ReadonlyMap<string, string>,
): Row {
  let selRow: Row | undefined;
  let compRow: Row | undefined;
  for (const r of readJsonl(path)) {
    if (aliasOf(r.repo, aliases) !== repo || r.ref !== ref || r.role !== role) continue;
    if (r.event === "select") [selRow, compRow] = [r, undefined];
    else if (r.event === "complete" && selRow !== undefined) compRow = r;
  }
  if (selRow === undefined) return {};
  return compRow === undefined ? { select: selRow } : { select: selRow, complete: compRow };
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

function runOracle(home: string, ops: readonly (readonly [string, unknown])[]): unknown[] {
  const res = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    input: JSON.stringify(ops),
    encoding: "utf8",
    maxBuffer: 32 * 1024 * 1024,
    env: {
      ...process.env,
      HOME: home,
      TMPDIR: tmpdir(),
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
      AGENT_ORCHESTRATION_LEDGER: join(home, "ledger.jsonl"),
    },
  });
  assert.equal(res.status, 0, `python oracle failed: ${res.stderr}`);
  return JSON.parse(res.stdout) as unknown[];
}

void test("B7a P7a differential parity: _landing_receipt and _landing_review_approval", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p7a-app-"));
  try {
    const home = join(dir, "home");
    const catPath = join(dir, "catalog.yaml");
    const assetsPath = join(dir, "assets.yaml");
    const ledgerOk = join(dir, "ledger-ok.jsonl");
    const ledgerEmpty = join(dir, "ledger-empty.jsonl");
    const ledgerCap = join(dir, "ledger-cap.jsonl");
    const ledgerOrphan = join(dir, "ledger-orphan.jsonl");
    const ledgerMissing = join(dir, "missing.jsonl");

    writeFileSync(catPath, CATALOG_YAML, "utf8");
    writeFileSync(assetsPath, "providers: []\n", "utf8");
    const author: Row = {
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
    const writeL = (p: string, rs: readonly Row[]) =>
      writeFileSync(p, rs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeL(ledgerOk, [
      author,
      { ...author, base: OLD_BASE, head: OLD_HEAD },
      {
        event: "select",
        repo: "repo-x",
        ref: "PR-7",
        role: "implementer",
        effective: "prov-a:alpha-one@high",
      },
      {
        event: "select",
        repo: "repo-x",
        ref: "PR-7",
        role: "reviewer",
        effective: "prov-b:beta-one@high",
      },
    ]);
    writeL(ledgerEmpty, []);
    writeL(ledgerCap, [{ ...author, ref: "pr-7", base: OLD_BASE, head: OLD_HEAD }]);
    writeL(ledgerOrphan, [{ ...author, model: "orphan-one", family: "" }]);

    const catalog = loadCatalog(catPath, assetsPath);
    const revCross = makeReview();
    const revSame = makeReview({
      provider: "prov-a",
      model: "alpha-one",
      family: "alpha",
      relation: "same-family",
      run_id: "x".repeat(120),
    });
    const optsBase: Row = {
      cross_family_high_risk: true,
      scoped_cross_family_requirement: null,
      allow_authorized_exception: true,
    };
    const singleAssets: Row = { providers: [{ id: "prov-a", models: ["alpha-one", "alpha-two"] }] };
    const assetsObj: Row = {
      providers: [
        { id: "prov-a", models: ["alpha-one", "alpha-two"] },
        { id: "prov-b", models: ["beta-one"] },
      ],
    };

    const baseRec = {
      a: { base: BASE, head: HEAD, ref: "PR-7", risk: "high" } as Row,
      catalog: catPath,
      assets_path: assetsPath,
      assets: assetsObj,
      repo: "repo-x",
      ref: "PR-7",
      ledger: ledgerOk,
      aliases: {} as Record<string, string>,
      options: optsBase,
      rows: [revCross] as Row[],
      ready_idx: [0] as number[],
      head: HEAD,
      required: true,
      signal: "none",
      available: null as string[] | null,
      approvals: [] as Row[],
      legacy: true,
      explicit: false,
      chain: null as Row | null,
      legacy_item: null as { repo: string; ref: string } | null,
    };
    const empty = { rows: [] as Row[], ready_idx: [] as number[] };
    const lowA = { ...baseRec.a, risk: "low" };
    const w1: Row = {
      repo: "repo-x",
      ref: "PR-7",
      base: BASE,
      head: HEAD,
      approval: "https://example.test/w1",
    };
    const spellings = ["route", "prov-b"];
    const emergency = spellings.flatMap((target) =>
      spellings.map((provider) => ({
        ...baseRec,
        assets: {
          providers: [{ id: "prov-a" }, { id: "prov-b", aliases: ["route"] }],
          preferences: { approved_emergency: [target + ":*"] },
        },
        available: ["prov-a:alpha-one", provider + ":beta-extra"],
        rows: [revSame],
        explicit: true,
      })),
    );
    const recCases = [
      ...emergency,
      baseRec,
      ...["prov-b", "host.one/route"].map((provider) => ({
        ...baseRec,
        assets: {
          providers: [
            { id: "prov-a" },
            { id: "prov-b", aliases: ["host.one/route"], status: "exhausted" },
          ],
        },
        available: ["prov-a:alpha-one", provider + ":beta-one"],
        rows: [revSame],
      })),
      { ...baseRec, available: ["prov-a:alpha-one", "prov-b:beta-one"] },
      { ...baseRec, assets: singleAssets, available: ["prov-a:alpha-one"], rows: [revSame] },
      { ...baseRec, ...empty, available: ["prov-a:alpha-one"], approvals: [w1] },
      {
        ...baseRec,
        ...empty,
        available: ["prov-a:alpha-one"],
        options: { ...optsBase, allow_authorized_exception: false },
      },
      {
        ...baseRec,
        ...empty,
        assets: singleAssets,
        available: ["prov-a:alpha-one"],
        explicit: true,
      },
      { ...baseRec, ...empty, available: ["prov-a:alpha-one"], explicit: true },
      { ...baseRec, ...empty, available: ["prov-a:alpha-one", "prov-b:beta-one"], explicit: true },
      { ...baseRec, ...empty, available: null, explicit: true },
      { ...baseRec, ...empty, assets: singleAssets, available: null },
      {
        ...baseRec,
        ...empty,
        a: { ...baseRec.a, cap_source: [OLD_BASE, OLD_HEAD] },
        ledger: ledgerCap,
        explicit: true,
      },
      {
        ...baseRec,
        chain: { review_run: "r1", review_base: OLD_BASE, review_head: OLD_HEAD },
        rows: [makeReview({ base: OLD_BASE, head: OLD_HEAD })],
      },
      { ...baseRec, ...empty, ledger: ledgerOrphan },
      { ...baseRec, ...empty, ledger: ledgerEmpty, required: false, a: lowA },
      { ...baseRec, required: false, a: lowA, rows: [revSame] },
    ];

    const baseApp = {
      ...baseRec,
      a: { ...baseRec.a, ledger: ledgerOk } as Row,
      replay: { ...baseRec.a, ledger: ledgerOk } as Row,
      repo_dir: dir,
      clearing: false,
      item: null as { repo: string; itemId: string } | null,
      gate_inputs: {} as Row,
      approval_assets: assetsObj,
      attestation: {} as Row,
      parsed: {} as Row,
      names: ["repo-x"],
      rebase_errors: {} as Record<string, string>,
      cap_recovery: null as string | null,
    };
    const attOk: Row = {
      signal: "label:reviewed",
      head: HEAD,
      run_id: "rev-run-1",
      provider: "prov-b",
      model: "beta-one",
      posted_by: "reviewer",
      author_run_id: "rev-run-1",
    };
    const mergeA: Row = { ...baseRec.a, operation: "merge" };
    const appCases = [
      baseApp,
      { ...baseApp, clearing: true },
      { ...baseApp, signal: "label:reviewed", attestation: attOk },
      { ...baseApp, signal: "label:reviewed", attestation: {} },
      { ...baseApp, signal: "status:review/cross-family/7", attestation: {} },
      {
        ...baseApp,
        signal: "label:reviewed",
        assets: singleAssets,
        options: { ...optsBase, scoped_cross_family_requirement: "strict" },
      },
      { ...baseApp, ...empty, a: mergeA, replay: mergeA, ledger: ledgerEmpty },
      { ...baseApp, ...empty, ledger: ledgerMissing },
      { ...baseApp, ...empty, ledger: dir },
      { ...baseApp, rebase_errors: { "1": "rebased" }, cap_recovery: "cap override" },
    ];

    const ops: [string, unknown][] = [
      ...recCases.map((c): [string, unknown] => ["rec", c]),
      ...appCases.map((c): [string, unknown] => ["app", c]),
    ];
    const expected = runOracle(home, ops);
    assert.equal(expected.length, ops.length);

    let idx = 0;
    for (const [kind, raw] of ops) {
      const py = expected[idx++];
      const c = raw as typeof baseRec & typeof baseApp;
      const aliases = new Map<string, string>(Object.entries(c.aliases));
      const rows = c.rows;
      const ready = c.ready_idx.flatMap((i) => (rows[i] === undefined ? [] : [rows[i]]));
      if (kind === "rec") {
        const out: string[] = [];
        const pol: ApprovalPolicy = {
          parsed: c.explicit ? { "Review-options": { cross_family_high_risk: true } } : {},
          assets: toYamlMap(c.assets),
          approvalAssets: toYamlMap(c.assets),
          signal: c.signal,
          attestation: {},
          ref: c.ref,
          now: NOW,
          aliases,
          repo: c.repo,
          options: c.options,
          required: c.required,
          legacyItem: c.legacy_item,
        };
        let got: unknown;
        try {
          const ev = {
            available: c.available,
            catalog,
            rebaseErrors: new Set<number>(),
            rows,
            head: c.head,
            ready,
            chain: c.chain,
          };
          const res = landingReceipt([c.a, pol, ev, catalog, c.approvals], {
            implementationReceipt: (b, h, cap) =>
              readImpl(c.ledger, c.repo, c.ref, aliases, b, h, cap),
            scopeRows: () => [],
            emit: (line) => out.push(line),
          });
          got = ["ok", res, out];
        } catch (err) {
          if (err instanceof PyValueError) got = ["ValueError", err.message, out];
          else throw err;
        }
        if (idx <= emergency.length)
          assert.ok(Array.isArray(py) && py[0] === "ValueError", JSON.stringify(py));
        assert.deepEqual(got, py, `rec case ${idx}`);
      } else {
        const out: string[] = [];
        const ports: ApprovalPorts = {
          loadCatalog: (opt) => {
            try {
              return loadCatalog(c.catalog, c.assets_path);
            } catch {
              if (opt) return new Map([["models", []]]);
              throw new PyOSError("catalog");
            }
          },
          ledgerAttempt: (repo, ref, role, al) => readAttempt(c.ledger, repo, ref, role, al),
          implementationReceipt: (b, h, cap) =>
            readImpl(c.ledger, c.repo, c.ref, aliases, b, h, cap),
          scopeRows: () => [],
          emit: (line) => out.push(line),
        };
        const res = landingReviewApproval(
          {
            a: c.a,
            replay: c.replay,
            repoDir: c.repo_dir,
            clearing: c.clearing,
            item: c.item,
            gateInputs: c.gate_inputs,
            policy: {
              parsed: c.parsed,
              assets: toYamlMap(c.assets),
              approvalAssets: toYamlMap(c.approval_assets),
              signal: c.signal,
              attestation: c.attestation,
              ref: c.ref,
              now: NOW,
              aliases,
              repo: c.repo,
              options: c.options,
              required: c.required,
              legacyItem: c.legacy_item,
            },
            evidence: {
              available: c.available,
              catalog: null,
              rebaseErrors: new Set(Object.keys(c.rebase_errors).map(Number)),
              rows,
              head: c.head,
              ready,
              chain: c.chain,
            },
            capRecovery: c.cap_recovery,
          },
          ports,
        );
        const got =
          "rc" in res
            ? ["stop", res.rc, res.reason, res.action, res.recovery ?? null]
            : ["ok", res.attested.size, res.qualifying, res.ready.length, out];
        assert.deepEqual(got, py, `app case ${idx}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
