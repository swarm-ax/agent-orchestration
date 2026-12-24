import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { rowsOf } from "../host/ledger.ts";
import {
  calibrateRanking,
  calibrationSettings,
  fixed,
  rankingFit,
  type Candidate,
  type Row,
} from "./entry.ts";
import { asYaml, catalogOf, dense, of, options, python, write } from "./synthetic.test.ts";

// Differential parity: Python's `_finish_ranking`, measured cost off, against `calibrateRanking`.
const base = mkdtempSync(join(tmpdir(), "calibrated-order-"));
after(() => rmSync(base, { recursive: true, force: true }));

writeFileSync(
  join(base, "catalog.local.yaml"),
  'models:\n  - id: gpt-6-2-sol\n    replaces: claude-opus-5-5\n    prior_epoch: "2026-12-03"\n',
);
const catalog = catalogOf(base);

const MODELS = ["gpt-6-2-sol", "claude-opus-5-5", "other-model", "lone-model", "x"];
/** An alias's candidates answer to their pool's name too. */
const POOLS: Record<string, string> = { codex: "codex", spare: "shared" };
const loud = { calibration_scale_per_pct: 3, calibration_max_points: 15, total_max_points: 20 };
const SELECTIONS = [
  {},
  { calibration: "on" },
  { calibration: "on", ...loud, tie_margin: 0 },
  { calibration: "auto", ...loud },
  { calibration: "on", ...loud, tie_margin: 3, calibration_cross_cost: "never" },
  { ...loud, tie_margin: 5, calibration_cross_cost: "free" },
  { calibration: "on", ...loud, calibration_emergency_surcharge: 5, total_max_points: 2 },
  {
    calibration: "on",
    ...loud,
    calibration_exclude: ["gpt-6-2-sol", "spare:other-model", "shared:claude-opus-5-5"],
  },
  { min_coverage: 1 },
  { calibration: "on", calibration_scale_per_pct: 0.01, calibration_half_life_days: 3 },
  // No points at all, so only the rounds and severity buckets can reorder.
  { calibration: "on", calibration_max_points: 0 },
  { calibration: "off" },
];

/** `select.tie_margin`, the band width while pacing counts; undefined keeps its default. */
const PACING = [undefined, 0, 4];

/** A small, seeded pool of candidates that share prefixes often enough to band. */
function candidates(seed: number): Candidate[] {
  let state = seed * 2654435761 + 7;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
  const paced = next(2) === 0;
  const seen = new Set<string>();
  const rows: Candidate[] = [];
  for (let at = 2 + next(7); at > 0; at -= 1) {
    const provider = pick(["codex", "codex", "spare"]);
    const id = pick(MODELS);
    const effort = pick(["low", "low", "high"]);
    if (seen.has(`${provider} ${id} ${effort}`)) continue;
    seen.add(`${provider} ${id} ${effort}`);
    const surplus = paced ? pick([0, 0.5, 2, 9]) : 0;
    const emergency = next(3) === 0;
    const worth = emergency ? 0 : Math.min(2.5, surplus);
    const key = [
      0,
      next(5) === 0 ? 1 : 0,
      0,
      0,
      2,
      -worth,
      next(2),
      next(3),
      next(3),
      0,
      0,
      40 + next(9),
    ];
    const pair = `${provider}:${id}`;
    rows.push({ pair, provider, id, pool: POOLS[provider] ?? "", effort, key, emergency, surplus });
  }
  return rows.toSorted((a, b) => {
    const at = a.key.findIndex((value, index) => value !== b.key[index]);
    return at < 0 ? 0 : (a.key[at] ?? 0) - (b.key[at] ?? 0);
  });
}

/** Enough turns on one tier that rungs carry their own secondary measures. */
function heavy(seed: number): Row[] {
  let state = seed * 2654435761 + 3;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  // Each rung has its own odds, so rungs that score alike can still differ in rounds or severity.
  const odds = new Map<string, number>();
  return Array.from({ length: 40 + next(80) }, (_, turnAt): Row[] => {
    const ref = `item-${turnAt}`;
    const model = MODELS[next(3)] ?? "x";
    const effort = next(3) === 0 ? "high" : "low";
    const rung = `${model} ${effort}`;
    const failing = odds.get(rung) ?? next(10);
    odds.set(rung, failing);
    const own = { ref, model, effort, provider: "codex", complexity: "standard", risk: "low" };
    const rounds = Array.from({ length: next(2) === 0 ? 1 + next(3) : 0 }, (__, round) =>
      of("review-round", `05T1${2 + round}:00:00`, {
        ref,
        implementer: model,
        result: round === 0 && next(10) < failing ? "findings" : "clean",
        head: `h${round}`,
      }),
    );
    return [
      of("select", "05T10:00:00", own),
      of("complete", "05T11:00:00", { ...own, outcome: next(20) < failing ? "failed" : "ok" }),
      ...rounds,
    ];
  }).flat();
}

const script = String.raw`

import json, os, sys
from types import SimpleNamespace
os.environ["AO_LEDGER_CACHE"] = "0"
sys.path.insert(0, sys.argv[1])
import orch as core
from datetime import datetime
ranking = core._sibling_module("orch_ranking")
history = core._sibling_module("orch_selection_history")
class Pooled(dict):
    def canonical_provider(self, provider):
        return {"spare": "shared"}.get(provider, provider)
catalog = core.load_catalog_with_local(core.DEF_CATALOG, os.path.join(sys.argv[2], "assets.yaml"))
given = json.load(sys.stdin)
out = []
for index, offered in enumerate(given["offered"]):
    ledger = history.ranking_rows(core, os.path.join(sys.argv[2], str(index), "ledger.jsonl"))
    assets = {"preferences": dict(given["preferences"][index], ledger={"repo_aliases": {"orchard-old": "orchard"}})}
    assets = Pooled(assets)
    ctx = SimpleNamespace(role="implementer", complexity="standard", risk="low", assets=assets,
                          catalog=catalog, now=datetime.fromisoformat(given["now"]))
    rows = []
    for c in offered:
        row = {"pair": c["pair"], "provider": c["provider"], "model": {"id": c["id"], "cost": "normal"},
               "effort": c["effort"], "key": tuple(c["key"]), "emergency": c["emergency"],
               "quota_surplus": c["surplus"], "apply_quota_pacing": True}
        row["adjustment"] = ranking._adjustment(core, row, ctx)
        rows.append(row)
    lines = []
    _, applied = ranking._finish_ranking(core, ctx, ("", lambda: ledger), rows, lines,
                                         lambda row: row["key"], "precedence", False, None)
    out.append({"rows": [[r["pair"], r["effort"]] for r in rows], "lines": lines, "applied": bool(applied)})
ties = [format(value, spec) for value in given["ties"] for spec in (".0f", ".1f")]
json.dump([out, ties], sys.stdout)
`;

/** Which round of the settings a case is in, so each setting meets every ledger shape. */
const shape = (at: number, rounds: number): number => Math.floor(at / (rounds * SELECTIONS.length));

const CASES = 3300;
const NOW = "2026-12-10T00:00:00Z";
const TIES = [
  0,
  -0,
  0.25,
  -0.25,
  0.75,
  -0.75,
  1.25,
  0.5,
  -0.5,
  1.5,
  2.5,
  -2.5,
  12.5,
  37.5,
  0.05,
  -0.04,
  0.35,
  1.45,
  100 / 3,
  62.5,
  -1.75,
];

void test("the calibrated order and its note match Python's", () => {
  const ledgers = Array.from({ length: CASES }, (_, at) =>
    shape(at, 1) % 2 === 0 ? dense((at % 300) + 1) : heavy((at % 300) + 1),
  );
  const folders = ledgers.map((rows, at) => write(base, at, rows));
  const offered = folders.map((_, at) => candidates(at + 1));
  const preferences = folders.map((_, at) => {
    const selection = SELECTIONS[at % SELECTIONS.length] ?? {};
    const margin = PACING[shape(at, 2) % PACING.length];
    return margin === undefined ? { selection } : { selection, select: { tie_margin: margin } };
  });
  const [expected, ties] = python(script, base, {
    offered,
    preferences,
    now: NOW.replace("Z", "+00:00"),
    ties: TIES,
  }) as [unknown[], string[]];
  assert.deepEqual(
    TIES.flatMap((value) => [fixed(value, 0), fixed(value, 1)]),
    ties,
  );
  const seen = new Set<string>();
  folders.forEach((folder, at) => {
    const settings = calibrationSettings(asYaml({ preferences: preferences[at] }));
    const now = Date.parse(NOW) * 1000;
    const fit = rankingFit(rowsOf(folder), catalog, settings, { ...options(base), now });
    const rows = offered[at] ?? [];
    const got = calibrateRanking(rows, fit, {
      complexity: "standard",
      risk: "low",
      settings,
      pacingMargin: PACING[shape(at, 2) % PACING.length] ?? 0.5,
    });
    const order = got.rows.map((row) => [row.pair, row.effort]);
    assert.deepEqual(
      { rows: order, lines: got.lines, applied: got.applied },
      expected[at],
      `${at}`,
    );
    if (got.rows.some((row, index) => row !== rows[index])) seen.add("moved");
    for (const line of got.lines)
      for (const part of ["coverage", "keep", "pick", "n=", "lineage", "discount"])
        if (line.includes(part)) seen.add(part);
  });
  const reached = ["coverage", "discount", "keep", "lineage", "moved", "n=", "pick"];
  assert.deepEqual([...seen].toSorted(), reached);
});
