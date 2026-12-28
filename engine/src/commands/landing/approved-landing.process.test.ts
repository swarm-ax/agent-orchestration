// Differential tests (2,000 seeded ops) for `approvedLanding`, `buildReceiptInputs`, `buildReceiptEvidence`.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import test from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import { Defer } from "../review/report-text.ts";
import {
  approvedLanding,
  buildReceiptEvidence,
  buildReceiptInputs,
  type ApprovedLandingPorts,
} from "./entry-p8b.ts";
import { hold, type JsonObject, type Prepared } from "./entry.ts";
import { nodeStateFiles } from "./forge/state-files.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const NOW = { ms: Date.UTC(2026, 11, 24, 12, 30, 45), offsetMinutes: 0 };
const HEADS = ["a".repeat(40), "b".repeat(40), "c".repeat(40)] as const;
const BASES = ["1".repeat(40), "2".repeat(40)] as const;
const toYaml = (v: unknown): YamlMap => parseYaml(JSON.stringify(v)) as YamlMap;

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(r: () => number, xs: readonly T[]): T => xs[Math.floor(r() * xs.length)] as T;

const ORACLE = String.raw`
import argparse, contextlib, datetime, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc = orch._sibling_module("orch_landing_check")
lb = orch._sibling_module("orch_landing_base")
lr = orch._sibling_module("orch_landing_report")
NOW = datetime.datetime(2026, 12, 24, 12, 30, 45, tzinfo=datetime.timezone.utc)

class AssetDict(dict):
    def __init__(self, data, harness=None):
        super().__init__(data)
        self.harness = harness

class Gate:
    def __init__(self, inputs=None):
        self.inputs, self.grants, self.calls = dict(inputs or {}), {}, []
        self.passed_count, self.landing_decision, self.last_reason = 0, None, None
    def hold(self, reason, action=None, record=True):
        self.last_reason = reason
        self.calls.append([reason, action])
        return 3
    def passed(self, **kw):
        self.passed_count += 1

def make_ns(d):
    ns = argparse.Namespace(
        ref=None, risk="low", repo=None, repo_name=None, base=None, head=None, available=None,
        ledger=None, assets=None, catalog=None, now=None, adapter=None, forge_state=None,
        target=None, write_receipt=None, merge_method=None, attestation=None, operation=None,
        receipt=None, current_harness=None, clear_followup=None, entry=None,
    )
    for k, v in d.items():
        setattr(ns, k, v)
    return ns

def op_approved(c):
    a, gate = make_ns(c["a"]), Gate(c["gate_inputs"])
    prep = types.SimpleNamespace(item=core.ForgeItem("github.com/org/repo", "42"), state=c["prepared_state"]) if c["prepared_state"] is not None else None
    assets = AssetDict(c["assets"], c["harness"]) if c["harness"] is not None else dict(c["assets"])
    pf = types.SimpleNamespace(
        gate=gate, prepared=prep, clearing=c["clearing"], replay=a, assets_path="/tmp/a.yaml",
        blocking_followups=[], loaded=({"source_rel": c["policy_source"]} if c["policy_source"] is not None else {}),
    )
    pol = types.SimpleNamespace(
        assets=assets, parsed=c["parsed"], signal=c["signal"], options=c["options"],
        required=c["required"], legacy_item=c["legacy_item"], queue=c["queue"],
        target_policy=c["target_policy"], repo=c["repo"], ref=c["ref"],
        ledger_path=c["ledger_path"], now=NOW, adapter_attestation=c["adapter_attestation"],
    )
    rows = c["rows"]
    ready = [rows[i] for i in c["ready_idx"]]
    attested = {id(ready[i]): c["attested"][i] for i in range(len(ready)) if c["attested"][i] is not None}
    ev = types.SimpleNamespace(
        available=c["available"], catalog=c["catalog"], rebase_errors={},
        rows=rows, disclosure_rows=c["disclosure_rows"], head=c["head"], ready=ready, chain=c["chain"],
    )
    app = types.SimpleNamespace(catalog=c["catalog"], attested=attested, qualifying=c["qualifying"], ready=ready)
    finished_cap, chain_calls = [], []
    orig = (
        lc._check_landing_target, lb.append_merge_chain_checked, core._finish_landing,
        core._landing_followups._landing_followup_inputs, core._landing_followups._landing_followup_decision, lr.LandingReport,
    )
    class FakeLR:
        def __init__(self, g, *args): self._g = g
        def passed(self, **kw): self._g.passed(**kw)
    def fake_target(*args):
        return gate.hold("stale-base", "hold landing; target moved since the branch base; update") if c["target_hold"] else None
    def fake_chain(core_, a_, pol_, g_, dec_, ev_):
        chain_calls.append([ev_.chain, ev_.head, dec_.attempt])
        return g_.hold("merge-chain-ledger", f"hold landing; restore write access to {pol_.ledger_path}, then rerun land-check with the same range") if c["chain_hold"] else None
    def fake_finish(a_, prepared_, repo_, inputs_, evidence_, action_, att_, g_):
        g_.passed()
        finished_cap.append({"repo": repo_, "inputs": inputs_, "evidence": evidence_, "action": action_, "att": att_})
        core._action(action_)
        return 0
    def fake_fui(core_, a_, pf_, pol_, cat_, avail_):
        return (c["fu_catalog"] if c["fu_catalog"] is not None else cat_), None, c["fu_hold_hours"], list(c["fu_list"]), [(fu, "r") for fu in c["fu_list"]], c["fu_hold"]
    def fake_fud(**kw):
        return gate.hold("review-followup-ready", "hold landing; run followup") if c["fu_dec_hold"] else kw["approve"](c["fu_dec_action"])
    buf = io.StringIO()
    try:
        lc._check_landing_target, lb.append_merge_chain_checked, core._finish_landing = fake_target, fake_chain, fake_finish
        core._landing_followups._landing_followup_inputs, core._landing_followups._landing_followup_decision, lr.LandingReport = fake_fui, fake_fud, FakeLR
        with contextlib.redirect_stdout(buf):
            rc = lc._approved_landing(core, a, pf, pol, ev, app, None, None)
        lines = buf.getvalue().splitlines()
        action = gate.calls[-1][1] if (gate.calls and gate.calls[-1][1] is not None) else (lines.pop().removeprefix("action: ") if (lines and lines[-1].startswith("action: ")) else None)
        return {
            "rc": rc, "reason": gate.last_reason, "action": action, "lines": lines,
            "grants": gate.grants, "passed": gate.passed_count > 0,
            "manual_land": vars(a).get("_manual_land"),
            "reval": list(vars(a)["_revalidated_chain_state"]) if "_revalidated_chain_state" in vars(a) else None,
            "finished": finished_cap[0] if finished_cap else None, "chain_calls": chain_calls,
        }
    finally:
        lc._check_landing_target, lb.append_merge_chain_checked, core._finish_landing, core._landing_followups._landing_followup_inputs, core._landing_followups._landing_followup_decision, lr.LandingReport = orig

ops = json.load(open(sys.argv[1], encoding="utf-8"))
sys.stdout.write(json.dumps([op_approved(op) for op in ops]))
`;

function genParsed(rng: () => number): Record<string, unknown> {
  const parsed: Record<string, unknown> = {};
  if (rng() < 0.5) parsed["Review-attest"] = pick(rng, ["reviewer", "orchestrator-with-run-id"]);
  if (rng() < 0.5) parsed["High risk"] = ["auth/**"];
  if (rng() < 0.6) parsed["Land"] = "gh pr merge --squash";
  if (rng() < 0.4) parsed["Merge-queue"] = "on";
  if (rng() < 0.4) parsed["Merge-queue-checks"] = pick(rng, ["auto", "in-queue", null]);
  if (rng() < 0.3) parsed["Merged-result check"] = ["pytest"];
  if (rng() < 0.3) parsed["Merged-result env"] = ["CI"];
  return parsed;
}

function genQualifying(rng: () => number): unknown {
  const qualKind = pick(rng, ["none", "review", "exception"]);
  if (qualKind === "none") return null;
  if (qualKind === "review")
    return { author: { role: "implementer" }, review: { run_id: pick(rng, ["r1", "", null]) } };
  return {
    author: { role: "implementer" },
    exception: {
      repo: "org/repo",
      ref: "pr-42",
      base: BASES[0],
      head: HEADS[0],
      approval: "https://ex",
    },
  };
}

function genApprovedOps(
  rng: () => number,
  count: number,
  ledgerPath: string,
  adpPath: string,
): Record<string, unknown>[] {
  const catA = {
    models: [
      { id: "alpha-one", family: "alpha", provider: "p1", rating: 60 },
      { id: "beta-one", family: "beta", provider: "p2", rating: 65 },
      { id: "unrated-one", family: "gamma", provider: "p3", rating: "unrated" },
    ],
  };
  const adjObj = {
    finding_id: "F1",
    original_class: "security",
    adjudicated_class: "accepted-risk",
    reason_code: "unreachable_guard",
    evidence_ref: "src/a.py:9",
    note: "Guarded at boundary",
    actor_role: "orchestrator",
  };
  return Array.from({ length: count }, () => {
    const isPrep = rng() < 0.55;
    const rows = [
      { event: "review-round", run_id: "r1", result: "clean" },
      { event: "review-round", run_id: "r2", result: "clean" },
    ];
    const readyIdx = pick(rng, [[0], [0, 1], []]);
    const qualifying = genQualifying(rng);
    const parsed = genParsed(rng);
    const hasChain = rng() < 0.35;
    return {
      a: {
        ref: pick(rng, ["github.com/org/repo#42", "feat/x"]),
        risk: pick(rng, ["low", "high"]),
        adapter: isPrep ? pick(rng, ["github", adpPath, null]) : null,
        merge_method: pick(rng, [null, "", "rebase", "merge"]),
        ...(rng() < 0.12 ? { _revalidate_only: true } : {}),
      },
      clearing: rng() < 0.12,
      prepared_state: isPrep
        ? {
            repo: "github.com/org/repo",
            target: "github.com/org/repo#42",
            base: BASES[0],
            base_ref: "main",
            head: HEADS[0],
            body: rng() < 0.4 ? "## Orchestrator adjudications\n- F1\n" : "PR description",
          }
        : null,
      policy_source: pick(rng, [".agents/orchestration.md", null]),
      assets: {
        preferences: {
          review: { attest: pick(rng, ["reviewer", "orchestrator-with-run-id", "invalid"]) },
        },
      },
      harness: pick(rng, ["codex", "claude", null]),
      parsed,
      signal: pick(rng, ["none", "status:review/cross-family/check"]),
      options: { max_rounds: 3 },
      required: rng() < 0.45,
      legacy_item: rng() < 0.25 ? { repo: "org/repo", ref: "pr-42" } : null,
      queue: rng() < 0.45,
      target_policy: parsed["Land"] !== undefined ? { Land: parsed["Land"] } : {},
      repo: "org/repo",
      ref: "github.com/org/repo#42",
      ledger_path: ledgerPath,
      adapter_attestation: rng() < 0.3 ? { signal: "status:x" } : null,
      rows,
      ready_idx: readyIdx,
      attested: readyIdx.map(() => (rng() < 0.5 ? { signal: { ok: true } } : null)),
      disclosure_rows: rng() < 0.12 ? [{ run_id: "r1", _adjudications: [adjObj] }] : [],
      available: pick(rng, [
        null,
        [],
        ["p1:alpha-one"],
        ["p2:beta-one", "p1:alpha-one", "p3:unrated-one"],
      ]),
      catalog: pick(rng, [null, {}, catA]),
      head: HEADS[0],
      chain: hasChain ? { merges: [HEADS[1]] } : null,
      qualifying,
      gate_inputs: rng() < 0.3 ? { waived_verification: { reason: "ok" } } : {},
      target_hold: rng() < 0.12,
      chain_hold: hasChain && rng() < 0.25,
      fu_catalog: pick(rng, [null, catA, { models: [] }]),
      fu_hold_hours: pick(rng, [0, 12, 24]),
      fu_list:
        rng() < 0.45 ? [{ ref: "github.com/org/repo#42", kind: "resume", needs: "!alpha" }] : [],
      fu_hold: rng() < 0.15 ? { ref: "current-task" } : null,
      fu_dec_hold: rng() < 0.35,
      fu_dec_action: pick(rng, ["land now", "land now; schedule wakeup at 14:00"]),
    };
  });
}

void test("differential: 2,000 seeded approvedLanding + receipt ops match Python with 0 divergences", () => {
  const base =
    [process.env.TMPDIR, process.env.TMP, process.env.TEMP].find(
      (value) => value !== undefined && value !== "",
    ) ?? "/tmp";
  const dir = mkdtempSync(join(base, "ao-p8b-app-"));
  const ledgerPath = join(dir, "ledger.jsonl");
  const adpPath = join(dir, "adapter.sh");
  writeFileSync(ledgerPath, "");
  writeFileSync(adpPath, "#!/bin/sh\n");
  try {
    const ops = genApprovedOps(mulberry32(2026122502), 2000, ledgerPath, adpPath);
    const opsFile = join(dir, "ops.json");
    writeFileSync(opsFile, JSON.stringify(ops));
    const py = spawnSync("python3", ["-c", ORACLE, opsFile], {
      cwd: ROOT,
      encoding: "utf8",
      maxBuffer: 64 * 1024 * 1024,
      env: { ...process.env, HOME: join(dir, "home"), TMPDIR: dir, AO_REQUIRE_ENGINE_SANDBOX: "1" },
    });
    assert.equal(py.status, 0, py.stderr);
    const expected = JSON.parse(py.stdout) as unknown[];
    const fsFiles = nodeStateFiles(ROOT);
    let deferred = 0;

    for (let idx = 0; idx < ops.length; idx++) {
      const c = ops[idx] as Record<string, unknown>;
      try {
        const lines: string[] = [];
        const grants: Record<string, string> = {};
        const chainCalls: unknown[] = [];
        let passed = false;
        const finBox: {
          val: { inputs: Record<string, unknown>; evidence: unknown; action: string } | null;
        } = { val: null };
        const rows = c["rows"] as Record<string, unknown>[];
        const ready = (c["ready_idx"] as number[]).map((j) => rows[j] as Record<string, unknown>);
        const attested = new Map<Record<string, unknown>, unknown>();
        (c["attested"] as (Record<string, unknown> | null)[]).forEach((att, j) => {
          if (att !== null) attested.set(ready[j] as Record<string, unknown>, att);
        });
        const prep: Prepared | null =
          c["prepared_state"] !== null
            ? {
                item: { repo: "github.com/org/repo", itemId: "42" },
                state: c["prepared_state"] as Prepared["state"],
              }
            : null;
        const ports: ApprovedLandingPorts = {
          emit: (l) => lines.push(...l.split("\n")),
          defer: () => undefined,
          realpath: (p) => fsFiles.realpath(p),
          setGrant: (k, v) => {
            grants[k] = v;
          },
          onPassed: () => {
            passed = true;
          },
          checkTarget: () =>
            c["target_hold"] === true
              ? hold("stale-base", "hold landing; target moved since the branch base; update")
              : undefined,
          appendMergeChain: ({ chain, head, attempt }) => {
            chainCalls.push([chain, head, attempt]);
            return c["chain_hold"] === true
              ? hold(
                  "merge-chain-ledger",
                  `hold landing; restore write access to ${String(c["ledger_path"])}, then rerun land-check with the same range`,
                )
              : null;
          },
          mergeChain: {
            realpath: (p) => fsFiles.realpath(p),
            makedirs: () => undefined,
            lock: (_lp, w) => w(),
            recheck: (_lp, _dl, s) => (s(), null),
            appendLedger: () => undefined,
            ledgerRevision: () => "rev-next",
          },
          finishLanding: ({ repo, inputs, evidence, action, adapterAttestation }) => {
            passed = true;
            const rec = { inputs, evidence, action };
            Object.assign(rec, { repo, att: adapterAttestation });
            finBox.val = rec;
            return { rc: 0, action, recorded: null, lastReason: null, passed: true };
          },
          followupInputs: (cat) => ({
            catalog: c["fu_catalog"] ?? cat,
            exposed: null,
            holdHours: c["fu_hold_hours"] as number,
            allFollowups: c["fu_list"] as Record<string, unknown>[],
            followups: (c["fu_list"] as Record<string, unknown>[]).map((f) => [f, "r"] as const),
            hold: c["fu_hold"],
          }),
          followupDecision: ({ approve }) =>
            c["fu_dec_hold"] === true
              ? { stop: hold("review-followup-ready", "hold landing; run followup") }
              : approve(c["fu_dec_action"] as string),
        };
        const aObj = c["a"] as Record<string, unknown>;
        const polArg = {
          parsed: c["parsed"] as Record<string, unknown>,
          assets: toYaml(c["assets"]),
          signal: c["signal"] as string,
          adapterAttestation: c["adapter_attestation"] as JsonObject | null,
          ref: c["ref"] as string,
          now: NOW,
          repo: c["repo"] as string | null,
          ledgerPath: c["ledger_path"] as string,
          options: c["options"] as JsonObject,
          required: c["required"] as boolean,
          legacyItem: c["legacy_item"] as { repo: string; ref: string } | null,
          queue: c["queue"] as boolean,
          targetPolicy: c["target_policy"] as Record<string, unknown>,
          harness: c["harness"] as string | null,
        };
        const res = approvedLanding(
          {
            a: aObj,
            preflight: {
              clearing: c["clearing"] as boolean,
              prepared: prep,
              policySource: c["policy_source"] as string | null,
            },
            policy: polArg,
            evidence: {
              available: c["available"] as string[] | null,
              catalog: c["catalog"],
              rows,
              disclosureRows: c["disclosure_rows"] as Record<string, unknown>[],
              head: c["head"] as string,
              ready,
              chain: c["chain"] as Record<string, unknown> | null,
            },
            approval: {
              catalog: c["catalog"],
              attested,
              qualifying: c["qualifying"] as never,
              ready,
            },
            waivedVerification: (c["gate_inputs"] as Record<string, unknown>)[
              "waived_verification"
            ],
          },
          ports,
        );
        assert.deepEqual(
          {
            rc: res.stop.rc,
            reason: res.stop.lastReason,
            action: res.stop.action,
            lines,
            grants,
            passed,
            manual_land: res.manualLand ?? null,
            reval: res.revalidatedChainState ? [...res.revalidatedChainState] : null,
            finished: finBox.val,
            chain_calls: chainCalls,
          },
          expected[idx],
          `approved op ${idx}`,
        );
        const fin = finBox.val;
        if (fin !== null) {
          assert.deepEqual(
            buildReceiptEvidence({
              qualifying: c["qualifying"] as never,
              ready,
              attested,
              rows,
              waivedVerification: (c["gate_inputs"] as Record<string, unknown>)[
                "waived_verification"
              ],
              chain: c["chain"] as Record<string, unknown> | null,
            }),
            fin.evidence,
          );
          const checkFu = aObj["risk"] === "high" || (prep !== null && c["required"] === true);
          assert.deepEqual(
            buildReceiptInputs({
              a: aObj,
              policy: polArg,
              policySource: c["policy_source"] as string | null,
              available: c["available"] as string[] | null,
              catalog: fin.inputs["catalog"] ?? null,
              realpath: (p) => fsFiles.realpath(p),
              followups: checkFu
                ? {
                    holdHours: c["fu_hold_hours"] as number,
                    followups: c["fu_list"] as Record<string, unknown>[],
                    landingAction: fin.action,
                  }
                : null,
            }),
            fin.inputs,
          );
        }
      } catch (err) {
        if (err instanceof Defer) deferred += 1;
        else throw err;
      }
    }
    assert.ok(deferred / ops.length < 0.05, `too many defers: ${deferred}/${ops.length}`);
    assert.equal(readFileSync(ledgerPath, "utf8"), "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
