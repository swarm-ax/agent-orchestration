import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";

import { parseYaml, type YamlMap } from "../../core/yaml.ts";
import type { Row } from "../review/projection.ts";
import { Defer } from "../review/report-text.ts";
import {
  checkLandingVerification,
  landingFixCommand,
  reviewDiscovery,
  reviewExceptionMatches,
  suspiciousRepo,
} from "./entry-p6b.ts";

const ROOT = resolve(import.meta.dirname, "../../../..");
const BASES = ["0".repeat(40), "1".repeat(40), "2".repeat(40), "3".repeat(40)] as const;
const HEADS = ["a".repeat(40), "b".repeat(40), "c".repeat(40), "d".repeat(40)] as const;
const REFS = ["github.com/org/example#42", "PR-42"] as const;
type Op = Record<string, unknown>;
type VerifOpts = Parameters<typeof checkLandingVerification>[0]["options"];

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const pick = <T>(rng: () => number, xs: readonly T[]): T => xs[Math.floor(rng() * xs.length)] as T;
const mkOpts = (rng: () => number) => ({
  max_rounds: 1 + Math.floor(rng() * 4),
  stop_on_regression: rng() < 0.5,
  after_cap_blocking: (rng() < 0.5 ? ["security"] : ["security", "bug"]) as readonly string[],
  block_followups_before_cap: rng() < 0.5,
  round_counting: rng() < 0.5 ? "patch" : "review",
  allow_authorized_exception: rng() < 0.5,
});
const mkRound = (
  runId: string,
  result: string,
  base: string,
  head: string,
  extra: Row = {},
): Row => ({
  event: "review-round",
  run_id: runId,
  repo: "example",
  ref: REFS[0],
  base,
  head,
  dirty: false,
  result,
  evidence: ["ok"],
  role: "reviewer",
  relation: "cross-family",
  ...extra,
});
const yamlOf = (obj: unknown): YamlMap => parseYaml(JSON.stringify(obj)) as YamlMap;
const aliasMap = (v: unknown) => new Map(Object.entries(v as Record<string, string>));

const ORACLE = String.raw`
import argparse, contextlib, io, json, sys, types
sys.path.insert(0, "skills/agent-orchestration/scripts")
import orch
core = orch._review_outcome.args[0]
lc, rv = orch._sibling_module("orch_landing_check"), orch._sibling_module("orch_review_verification")
re_ev = orch._sibling_module("orch_review_range_evidence")
class Gate:
    def __init__(self): self.inputs, self.calls = {}, []
    def hold(self, reason, action=None, record=True):
        self.calls.append([reason, action, record])
        if action is not None: core._action(action)
        return 3
def run_check_verif(op):
    gate, out, a = Gate(), io.StringIO(), argparse.Namespace(**op["a"])
    pf = types.SimpleNamespace(gate=gate, repo_dir=op["repo_dir"], item=(types.SimpleNamespace(ref=op["item_ref"]) if op["item_ref"] else None), clearing=op["clearing"])
    pol = types.SimpleNamespace(repo=op["repo"], ref=op["ref"], aliases=op["aliases"], options=op["options"],
        approval_assets=({"preferences": {"review": {"authorized_exceptions": op["approvals"]}}} if op["approvals"] is not None else {}),
        legacy_item=({"ref": op["legacy_ref"]} if op["legacy_ref"] else None))
    covers = set(tuple(p) for p in op["covers"])
    saved = (rv._covers_gap, core._review_checkout_ref, core.def_assets, core._review_deltas._contained_fix_qualifier)
    rv._covers_gap = lambda c, rd, ex, gap: isinstance(ex[0], str) and isinstance(ex[1], str) and bool(core.COMMIT_SHA.fullmatch(ex[0])) and bool(core.COMMIT_SHA.fullmatch(ex[1])) and (ex[0], ex[1], gap.get("base"), gap.get("head")) in covers
    core._review_checkout_ref, core.def_assets = (lambda rd, r: op["checkout_ref"]), (lambda: op["default_assets"])
    core._review_deltas._contained_fix_qualifier = lambda *x, **k: (lambda row, prefix: row.get("relation") != "same-family" and op["qualify"])
    try:
        with contextlib.redirect_stdout(out):
            rc = rv.check_landing(core, a, pf, pol, op["rows"], [(n, r) for n, r in op["accepted"]], lambda: {"models": []},
                lambda b, h: ({"model": "impl-a", "role": "implementer"} if op["has_author"] else None), set(), op["head"], lc._review_exception_matches, {})
        lines, waived = out.getvalue().splitlines(), gate.inputs.get("waived_verification")
        if rc is None: return ["waived", waived, lines] if waived else ["clear", None, lines]
        return ["hold", rc, gate.calls[-1][0], gate.calls[-1][1], lines[:-1]]
    except ValueError as exc: return ["error", str(exc)]
    finally: rv._covers_gap, core._review_checkout_ref, core.def_assets, core._review_deltas._contained_fix_qualifier = saved
def run_helpers(op):
    s = op["sub"]
    if s == "exc_match": return ["ok", bool(lc._review_exception_matches(core, op["row"], op["repo"], set(op["refs"]), op["aliases"], op["base"], op["head"]))]
    if s == "discovery": return ["ok", core._review_discovery(argparse.Namespace(**op["a"]))]
    if s == "suspicious": return ["ok", bool(core._suspicious_repo(op["repo"]))]
    return ["ok", re_ev._review_fix_command(core, argparse.Namespace(**op["a"]), op["repo_dir"], op["repo"], op["ref"], op["base"], op["head"], resolves=op["resolves"])]
OPS = {"check_verif": run_check_verif, "helper": run_helpers}
print(json.dumps([OPS[op["kind"]](op) for op in json.load(sys.stdin)]))
`;

function runOracle(homeDir: string, ops: readonly Op[]): unknown[] {
  const proc = spawnSync("python3", ["-c", ORACLE], {
    cwd: ROOT,
    encoding: "utf8",
    input: JSON.stringify(ops),
    maxBuffer: 64 * 1024 * 1024,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: homeDir,
      TMPDIR: process.env.TMPDIR ?? "/dev/shm",
      AO_NO_DAEMON: "1",
      AO_REQUIRE_ENGINE_SANDBOX: "1",
      PYTHONIOENCODING: "utf-8",
    },
  });
  assert.equal(proc.status, 0, proc.stderr);
  return JSON.parse(proc.stdout) as unknown[];
}

function buildCheckVerifOps(rng: () => number, dir: string, n: number): Op[] {
  return Array.from({ length: n }, (_, i) => {
    const [bG, hG, bL, hL] = [
      pick(rng, BASES),
      pick(rng, HEADS),
      pick(rng, BASES),
      pick(rng, HEADS),
    ];
    const landBase = [bL, bL.toUpperCase(), bL.slice(0, 7), "", null][i % 5];
    const rows: Row[] = [
      mkRound(`g${i}`, "findings", bG, hG, {
        finding_classes: { "follow-up": 1 },
        unexecuted: rng() < 0.5 ? ["matrix"] : ["matrix", "smoke"],
        ...(rng() < 0.5 ? { implementer: "impl-a" } : {}),
      }),
    ];
    const covers: (string | null)[][] = [];
    if (rng() < 0.7) {
      const [b, h] = [rng() < 0.5 ? bL : pick(rng, BASES), rng() < 0.5 ? hL : pick(rng, HEADS)];
      rows.push(
        mkRound(`c${i}`, rng() < 0.75 ? "clean" : "findings", b, h, {
          relation: rng() < 0.25 ? "same-family" : "cross-family",
          ...(rng() < 0.2 ? { delta_from: pick(rng, HEADS) } : {}),
        }),
      );
      if (rng() < 0.35) covers.push([b, h, bG, hG]);
    }
    const w = {
      repo: "example",
      ref: REFS[0],
      base: bL,
      head: hL,
      approval: "https://example.invalid/w/1",
      verification: rng() < 0.7 ? ["matrix", "smoke"] : ["matrix"],
    };
    return {
      kind: "check_verif",
      a: { ...(landBase === null ? {} : { base: landBase }), head: hL, ref: REFS[0] },
      repo_dir: dir,
      repo: "example",
      ref: REFS[0],
      item_ref: rng() < 0.7 ? REFS[0] : null,
      checkout_ref: REFS[0],
      legacy_ref: rng() < 0.2 ? "PR-42" : null,
      aliases: rng() < 0.3 ? { old: "example" } : {},
      options: mkOpts(rng),
      approvals: rng() < 0.4 ? [w] : rng() < 0.5 ? [] : null,
      default_assets: join(dir, "assets.yaml"),
      clearing: rng() < 0.3,
      rows,
      accepted: [],
      head: hL,
      covers,
      qualify: rng() < 0.7,
      has_author: rng() < 0.6,
    };
  });
}

function buildHelperOps(rng: () => number, dir: string, n: number): Op[] {
  const subs = ["exc_match", "discovery", "suspicious", "fix_cmd"] as const;
  const badRepos = ["example", "", "unknown", ".dot", "t3-abcdef", "wt-1", "x-deadbeef", "a/b"];
  return Array.from({ length: n }, (_, i) => {
    const sub = subs[i % 4] ?? "exc_match";
    if (sub === "exc_match")
      return {
        kind: "helper",
        sub,
        row: {
          repo: pick(rng, ["example", "alias-a", "other"]),
          ref: pick(rng, REFS),
          base: pick(rng, BASES),
          head: pick(rng, HEADS),
        },
        repo: "example",
        refs: rng() < 0.5 ? [REFS[0]] : [...REFS],
        aliases: { "alias-a": "example" },
        base: BASES[0],
        head: HEADS[0],
      };
    if (sub === "discovery")
      return {
        kind: "helper",
        sub,
        a: {
          ...(rng() < 0.5 ? { review_discovery: pick(rng, ["p:a, q:b", "", " , "]) } : {}),
          ...(rng() < 0.5 ? { available: pick(rng, ["x:y", ""]) } : {}),
        },
      };
    if (sub === "suspicious") return { kind: "helper", sub, repo: pick(rng, badRepos) };
    return {
      kind: "helper",
      sub,
      a: { ref: REFS[0], ...(rng() < 0.4 ? { assets: join(dir, "a.yaml") } : {}) },
      repo_dir: dir,
      repo: rng() < 0.8 ? "example" : "",
      ref: REFS[0],
      base: pick(rng, [BASES[0], null]),
      head: pick(rng, [HEADS[0], null]),
      resolves: rng() < 0.5 ? ["r1", "r2"] : [],
    };
  });
}

function evalOp(op: Op): unknown {
  if (op["kind"] === "check_verif") {
    const covers = new Set((op["covers"] as (string | null)[][]).map((p) => JSON.stringify(p)));
    const approvalAssets =
      op["approvals"] === null
        ? yamlOf({})
        : yamlOf({ preferences: { review: { authorized_exceptions: op["approvals"] } } });
    const r = checkLandingVerification({
      a: op["a"] as Row,
      repoDir: op["repo_dir"] as string,
      repo: op["repo"] as string,
      ref: op["ref"] as string,
      itemRef: op["item_ref"] as string | null,
      checkoutRef: () => op["checkout_ref"] as string,
      legacyItemRef: op["legacy_ref"] as string | null,
      aliases: aliasMap(op["aliases"]),
      options: op["options"] as VerifOpts,
      approvalAssets,
      defaultAssets: op["default_assets"] as string,
      clearing: op["clearing"] === true,
      rows: op["rows"] as Row[],
      accepted: op["accepted"] as readonly (readonly [number, Row])[],
      head: op["head"] as string,
      rebaseErrors: new Map(),
      qualifies: (row) => row.relation !== "same-family" && op["qualify"] === true,
      authorFor: () =>
        op["has_author"] === true ? { model: "impl-a", role: "implementer" } : null,
      coversGap: (ex, gap) =>
        covers.has(JSON.stringify([ex[0], ex[1], gap.base ?? null, gap.head ?? null])),
    });
    if (r.kind === "clear") return ["clear", null, []];
    if (r.kind === "waived") return ["waived", r.waivedVerification, [...r.lines]];
    return ["hold", r.stop.rc, r.stop.recorded, r.stop.action, [...r.lines]];
  }
  const sub = op["sub"] as string;
  if (sub === "exc_match")
    return [
      "ok",
      reviewExceptionMatches(
        op["row"],
        op["repo"] as string,
        new Set(op["refs"] as string[]),
        aliasMap(op["aliases"]),
        [op["base"] as string, op["head"] as string],
      ),
    ];
  if (sub === "discovery") return ["ok", reviewDiscovery(op["a"] as Row)];
  if (sub === "suspicious") return ["ok", suspiciousRepo(op["repo"])];
  return [
    "ok",
    landingFixCommand(op["a"] as Row, {
      repoDir: op["repo_dir"] as string,
      repo: op["repo"] as string,
      ref: op["ref"] as string,
      base: op["base"],
      head: op["head"],
      resolves: op["resolves"] as readonly string[],
    }),
  ];
}

void test("2,000 op differential parity for verification gate & helpers + silent Defer", () => {
  const dir = mkdtempSync(join(process.env.TMPDIR ?? "/dev/shm", "ao-p6b-verif-"));
  try {
    const rng = mulberry32(0x617b7a6b);
    const ops = [...buildCheckVerifOps(rng, dir, 1200), ...buildHelperOps(rng, dir, 800)];
    assert.equal(ops.length, 2000);
    const pyResults = runOracle(join(dir, "home"), ops);
    let deferred = 0;
    for (const [i, op] of ops.entries()) {
      try {
        assert.deepEqual(evalOp(op), pyResults[i], `${String(op["kind"])} #${i}`);
      } catch (err) {
        if (err instanceof Defer) deferred++;
        else throw err;
      }
    }
    assert.equal(deferred / ops.length < 0.05, true, `deferred ${deferred}/${ops.length} >= 5%`);
    const beforeFiles = readdirSync(dir).sort();
    const protoObj = JSON.parse('{"__proto__":{"x":1}}') as Record<string, unknown>;
    assert.throws(
      () =>
        reviewExceptionMatches(protoObj, "example", new Set([REFS[0]]), new Map(), [
          BASES[0],
          HEADS[0],
        ]),
      Defer,
    );
    assert.deepEqual(readdirSync(dir).sort(), beforeFiles);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
