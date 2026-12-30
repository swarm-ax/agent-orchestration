// Differential tests for B7a P7a (`_valid_attestation`, `valid_status`, review exceptions) vs Python.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import fc from "fast-check";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { loadCatalog } from "../../reviewer-selection/entry.ts";
import { statusDigest, validAttestation } from "./review-attestation.ts";
import {
  applicableApprovals,
  reviewExceptionMatches,
  validWaiver,
  yamlToPlain,
} from "./review-exceptions.ts";

type Row = Readonly<Record<string, unknown>>;

const ROOT = resolve(import.meta.dirname, "../../../..");
const BASE = "1".repeat(40);
const HEAD = "2".repeat(40);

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
`;

const ORACLE = String.raw`
import argparse, json, sys
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
lp = orch._sibling_module("orch_landing_policy")
rv = orch._sibling_module("orch_review_verification")

def op_exc(c):
    v = bool(rv.valid_waiver(core, c["row"]))
    app = rv.applicable_approvals(c["approvals"], c["inputs"])
    m = bool(lc._review_exception_matches(
        core, c["match_row"], c["repo"], set(c["refs"]), c["aliases"], c["base"], c["head"]
    ))
    return [v, app, m]

def op_att(c):
    a = argparse.Namespace(ledger=c["ledger"])
    cat = core.load_catalog_with_local(c["catalog"], c["assets_path"])
    item = core.ForgeItem(c["item"]["repo"], c["item"]["itemId"]) if c.get("item") else None
    return lc._valid_attestation(
        core, a, c["evidence"], c["signal"], c["policy"], c["assets"], cat,
        c["assets_path"], c["repo"], c["review"], c["head"], item=item, same_family=c.get("same_family"),
    )

def op_proto(c):
    row = orch.load_yaml(c["yaml_path"])
    waiver_ok = bool(rv.valid_waiver(core, row))
    rev = json.loads(c["review_json"])
    base_rev = {k: v for k, v in rev.items() if k != "__proto__"}
    return [waiver_ok, lp.status_digest(core, rev), lp.status_digest(core, base_rev)]

OPS = {"exc": op_exc, "att": op_att, "proto": op_proto}
print(json.dumps([OPS[kind](payload) for kind, payload in json.load(sys.stdin)]))
`;

function readAttempt(
  path: string,
  repo: string | null,
  ref: unknown,
  role: "reviewer" | "implementer",
  aliases: ReadonlyMap<string, string>,
): Row {
  let rows: Row[];
  try {
    rows = readFileSync(path, "utf8")
      .split("\n")
      .filter((l) => l.trim() !== "")
      .map((l) => JSON.parse(l) as Row);
  } catch {
    return {};
  }
  let selRow: Row | undefined;
  let compRow: Row | undefined;
  for (const row of rows) {
    const ar = typeof row.repo === "string" ? (aliases.get(row.repo) ?? row.repo) : row.repo;
    if (ar !== repo || row.ref !== ref || row.role !== role) continue;
    if (row.event === "select") {
      selRow = row;
      compRow = undefined;
    } else if (row.event === "complete" && selRow !== undefined) {
      compRow = row;
    }
  }
  if (selRow === undefined) return {};
  return compRow === undefined ? { select: selRow } : { select: selRow, complete: compRow };
}

void test("B7a P7a differential parity: _valid_attestation and review exceptions", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/tmp", "ao-p7a-att-"));
  try {
    const home = join(dir, "home");
    const catPath = join(dir, "catalog.yaml");
    const assetsPath = join(dir, "assets.yaml");
    const ledgerOk = join(dir, "ledger-ok.jsonl");
    const ledgerSame = join(dir, "ledger-same.jsonl");
    const ledgerMissing = join(dir, "no-such-dir", "missing.jsonl");

    writeFileSync(catPath, CATALOG_YAML, "utf8");
    writeFileSync(assetsPath, "providers: []\n", "utf8");
    const writeL = (p: string, rs: readonly Row[]) =>
      writeFileSync(p, rs.map((r) => JSON.stringify(r)).join("\n") + "\n", "utf8");
    writeL(ledgerOk, [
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
    writeL(ledgerSame, [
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
        effective: "prov-a:alpha-two@high",
      },
    ]);

    const catalog = loadCatalog(catPath, assetsPath);
    const ops: [string, unknown][] = [];

    const excCases = fc.sample(
      fc.record({
        repo: fc.constantFrom("repo-x", "old-repo", "..", "bad repo", ""),
        ref: fc.constantFrom(
          "PR-7",
          "org/repo#7",
          "github.com/org/repo#7",
          "bad ref",
          "https://github.com/org/repo/pull/7",
        ),
        base: fc.constantFrom(BASE, HEAD, BASE.toUpperCase(), "short"),
        head: fc.constantFrom(HEAD, BASE, "1234"),
        approval: fc.constantFrom(
          "https://example.test/é",
          "https://example.test/é\u0085",
          "https://example.test/ok",
          "http://ok/x",
          "not-url",
          "",
        ),
        ver: fc.constantFrom(
          undefined,
          ["tést"],
          ["a\u200bb"],
          ["ci:unit"],
          [],
          ["dup", "dup"],
          ["bad,item"],
        ),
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
      const matchRow: Row = {
        repo: c.repo,
        ref: c.ref,
        base: c.base,
        head: c.head,
        approval: c.approval,
      };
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

    const reviewCross: Row = {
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
    };
    const reviewSame: Row = {
      ...reviewCross,
      provider: "prov-a",
      model: "alpha-two",
      family: "alpha",
      relation: "same-family",
    };
    const digest = statusDigest(reviewCross, null);
    const statusSig = "status:review/cross-family/7";
    const assetsObj = {
      providers: [
        { id: "prov-a", models: ["alpha-one", "alpha-two"] },
        { id: "prov-b", models: ["beta-one"] },
      ],
    };
    const baseAtt = {
      ledger: ledgerOk,
      catalog: catPath,
      assets_path: assetsPath,
      assets: assetsObj as Row,
      repo: "repo-x",
      review: reviewCross,
      head: HEAD,
      signal: "label:reviewed",
      policy: {} as Row,
      item: null as { repo: string; itemId: string } | null,
      same_family: null as string | null,
      evidence: {
        signal: "label:reviewed",
        head: HEAD,
        run_id: "rev-run-1",
        provider: "prov-b",
        model: "beta-one",
        posted_by: "reviewer",
        author_run_id: "rev-run-1",
      } as Row,
    };
    const orchEv: Row = {
      ...baseAtt.evidence,
      posted_by: "orchestrator",
      report: "https://example.test/report-1",
    };
    const stEv: Row = {
      ...baseAtt.evidence,
      signal: statusSig,
      target: "github.com/org/repo#7",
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
    };
    const attCases = [
      baseAtt,
      { ...baseAtt, evidence: { ...baseAtt.evidence, head: HEAD.toUpperCase() } },
      { ...baseAtt, evidence: orchEv },
      { ...baseAtt, evidence: orchEv, policy: { "Review-attest": "orchestrator-with-run-id" } },
      {
        ...baseAtt,
        evidence: orchEv,
        assets: { ...assetsObj, preferences: { review: { attest: "orchestrator-with-run-id" } } },
      },
      {
        ...baseAtt,
        signal: statusSig,
        item: { repo: "github.com/org/repo", itemId: "7" },
        evidence: stEv,
      },
      {
        ...baseAtt,
        signal: statusSig,
        item: { repo: "github.com/org/repo", itemId: "7" },
        evidence: {
          ...stEv,
          statuses: [{ ...(stEv.statuses as Row[])[0], description: "v2 review=bad" }],
        },
      },
      {
        ...baseAtt,
        ledger: ledgerSame,
        review: reviewSame,
        evidence: { ...baseAtt.evidence, provider: "prov-a", model: "alpha-two" },
        same_family: null,
      },
      {
        ...baseAtt,
        ledger: ledgerSame,
        review: reviewSame,
        evidence: { ...baseAtt.evidence, provider: "prov-a", model: "alpha-two" },
        same_family: "alpha",
      },
      { ...baseAtt, ledger: ledgerMissing },
      { ...baseAtt, head: "not-a-sha" },
    ];
    for (const c of attCases) ops.push(["att", c]);
    const protoYamlText = [
      "repo: repo-x",
      "ref: PR-7",
      `base: "${BASE}"`,
      `head: "${HEAD}"`,
      "approval: https://example.test/ok",
      "__proto__: typo",
    ].join("\n");
    const protoYamlPath = join(dir, "proto-waiver.yaml");
    writeFileSync(protoYamlPath, `${protoYamlText}\n`, "utf8");
    const protoReviewJson = `${JSON.stringify(reviewCross).slice(0, -1)},"__proto__":"typo","😀":1,"\uE000":2,"😀a":3}`;
    ops.push(["proto", { yaml_path: protoYamlPath, review_json: protoReviewJson }]);

    const res = spawnSync("python3", ["-c", ORACLE], {
      cwd: ROOT,
      input: JSON.stringify(ops),
      encoding: "utf8",
      maxBuffer: 32 * 1024 * 1024,
      env: {
        ...process.env,
        HOME: home,
        TMPDIR:
          [process.env.TMPDIR, process.env.TMP, process.env.TEMP].find(
            (value) => value !== undefined && value !== "",
          ) ?? "/tmp",
        AO_REQUIRE_ENGINE_SANDBOX: "1",
        AGENT_ORCHESTRATION_ASSETS: join(home, "assets.yaml"),
        AGENT_ORCHESTRATION_LEDGER: join(home, "ledger.jsonl"),
      },
    });
    assert.equal(res.status, 0, `python oracle failed: ${res.stderr}`);
    const expected = JSON.parse(res.stdout) as unknown[];
    assert.equal(expected.length, ops.length);

    let idx = 0;
    for (const [kind, raw] of ops) {
      const py = expected[idx++];
      if (kind === "exc") {
        const c = raw as Record<string, unknown>;
        const ctx = {
          repo: c.repo as string,
          aliases: new Map(Object.entries(c.aliases as Record<string, string>)),
        };
        const got = [
          validWaiver(c.row),
          applicableApprovals(c.approvals, (c.inputs as Row).waived_verification) ?? null,
          reviewExceptionMatches(c.match_row as Row, [
            ctx,
            new Set(c.refs as string[]),
            c.base,
            c.head as string,
          ]),
        ];
        assert.deepEqual(got, py, `exc case ${idx}`);
      } else if (kind === "proto") {
        const review = JSON.parse(protoReviewJson) as Row;
        const plain = Object.fromEntries(Object.entries(review).filter(([k]) => k !== "__proto__"));
        assert.deepEqual(
          [
            validWaiver(yamlToPlain(parseYaml(protoYamlText))),
            statusDigest(review, null),
            statusDigest(plain, null),
          ],
          py,
        );
      } else {
        const c = raw as typeof baseAtt;
        const got = validAttestation(
          [c.evidence, c.review, c.head, c.same_family, c.item],
          {
            signal: c.signal,
            parsed: c.policy,
            assets: parseYaml(JSON.stringify(c.assets)) as YamlMap,
            repo: c.repo,
          },
          catalog,
          { ledgerAttempt: (repo, ref, role, al) => readAttempt(c.ledger, repo, ref, role, al) },
        );
        assert.deepEqual(got, py, `att case ${idx}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
