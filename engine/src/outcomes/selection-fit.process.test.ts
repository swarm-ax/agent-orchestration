import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { rowsOf } from "../host/ledger.ts";
import { calibrationSettings, rankingFit, type Row } from "./entry.ts";
import {
  asYaml,
  catalogOf,
  dense,
  ledger,
  of,
  options,
  python,
  rung,
  TIERS,
  turn,
  write,
} from "./synthetic.test.ts";

// Differential parity: Python's `_calibration_fit`, its `selection_fit` included, and the port.
const base = mkdtempSync(join(tmpdir(), "selection-fit-"));
after(() => rmSync(base, { recursive: true, force: true }));

/** The newest model change: after every row, among the rows, and none. */
const CATALOGS = [
  'models:\n  - id: gpt-6-2-sol\n    prior_epoch: "2026-12-30"\n',
  'models:\n  - id: claude-opus-5-5\n    prior_epoch: "2026-12-04"\n',
  "models:\n  - id: gpt-6-2-sol\n    replaces: claude-opus-5-5\n",
];
const catalogs = CATALOGS.map((local, at) => {
  const folder = join(base, `catalog-${at}`);
  mkdirSync(folder);
  writeFileSync(join(folder, "catalog.local.yaml"), local);
  return { folder, catalog: catalogOf(folder) };
});

const MODELS = ["gpt-6-2-sol", "claude-opus-5-5", "other-model"];
const EFFORTS = ["low", "high"];
const NOW = [
  "2026-12-03T00:00:00Z",
  "2026-12-05T13:17:41Z",
  "2026-12-30T00:00:00Z",
  "2027-02-15T07:00:00Z",
] as const;
const off = { select: { measured_cost: { enabled: false } } };
const PREFERENCES = [
  {},
  { selection: { calibration_half_life_days: 2, min_coverage: 0 } },
  { selection: { calibration_half_life_days: 0.7 } },
  {},
  { selection: { calibration_half_life_days: 11 } },
  { selection: { calibration: "off" } },
  off,
  { ...off, selection: { calibration: "no-such-mode" } },
  { ...off, selection: { calibration: "on" } },
];

/** One row each that judges work, or only looks as if it did. */
const judged = (event: string, extra: Row): Row[] => [
  of("select", "02T10:00:00", { ...rung, complexity: "standard", risk: "low", ref: "a" }),
  of("complete", "02T11:00:00", {
    ...rung,
    complexity: "standard",
    risk: "low",
    ref: "a",
    outcome: "ok",
  }),
  of(event, "02T12:00:00", { ...rung, ref: "a", ...extra }),
];
const EDGES: Row[][] = [
  judged("review-round", { implementer: rung.model, result: "clean", head: "h" }),
  judged("review-round", { implementer: rung.model, result: "findings", head: "h" }),
  judged("review-round", { implementer: rung.model, result: "failed", head: "h" }),
  ...["failed", "stall", "incomplete", "rework", "quota", "blocked-design"].map((outcome) =>
    judged("complete", { outcome }),
  ),
  judged("complete", { outcome: "failed", role: "reviewer" }),
  judged("escalate", { from: "codex:gpt-6-2-sol@low" }),
  judged("revert", {}),
  judged("stalled-tick", { classification: "stalled" }),
  judged("stalled-tick", { classification: "busy" }),
  judged("friction", { failure_class: "context-cap" }),
  judged("friction", { failure_class: "other" }),
  // Later rows that Python does not rank do not move the anchor.
  [...turn("a", { outcome: "failed" }), of("usage", "04T00:00:00", { ref: "a" })],
  [...turn("a", { outcome: "failed" }), of("friction", "04T00:00:00", { ref: "a" })],
  // A later ranked row does, and one without a time does not.
  [...turn("a", { outcome: "failed" }), of("quota-sample", "04T00:00:00", {})],
  [...turn("a", { outcome: "failed" }), { event: "revert", repo: "orchard", ref: "a" }],
  [{ event: "revert", repo: "orchard", ref: "a" }],
];

const script = String.raw`
import json, os, sys
from types import SimpleNamespace
os.environ["AO_LEDGER_CACHE"] = "0"
sys.path.insert(0, sys.argv[1])
import orch as core
from datetime import datetime
ranking = core._sibling_module("orch_ranking")
history = core._sibling_module("orch_selection_history")
given = json.load(sys.stdin)
catalogs = [core.load_catalog_with_local(core.DEF_CATALOG, os.path.join(folder, "assets.yaml")) for folder in given["catalogs"]]
out = []
for index in range(given["ledgers"]):
    rows = history.ranking_rows(core, os.path.join(sys.argv[2], str(index), "ledger.jsonl"))
    assets = {"preferences": dict(given["preferences"][index % len(given["preferences"])], ledger={"repo_aliases": {"orchard-old": "orchard"}})}
    ctx = SimpleNamespace(role="implementer", complexity="standard", risk="low", assets=assets,
                          catalog=catalogs[index % len(catalogs)], now=datetime.fromisoformat(given["now"][index % len(given["now"])]))
    fit = ranking._calibration_fit(core, ctx, ("", lambda: rows), [1])
    if fit is None:
        out.append(None)
        continue
    estimates = []
    for model in given["models"]:
        for effort in given["efforts"]:
            for tier in given["tiers"]:
                e = fit.estimate(model, effort, tuple(tier))
                estimates.append([e.n, e.weight, e.raw, e.rates, e.baseline, e.secondary,
                                  e.lineage_from, e.score])
    out.append({"covered": fit.covered, "discounts": sorted(([*key, n] for key, n in fit.discounts.items()), key=lambda r: json.dumps(r, separators=(",", ":"))),
                "estimates": estimates})
json.dump(out, sys.stdout)
`;

const RANDOM = 250;

void test("select's fit and its gates match Python's", () => {
  // Each edge runs after every row (the fourth time), where the sums are aged.
  const ledgers = [
    ...EDGES,
    ...Array.from({ length: RANDOM }, (_, at) => ledger(at + 1)),
    ...Array.from({ length: RANDOM }, (_, at) => dense(at + 1)),
  ];
  const later = EDGES.length + 2 * RANDOM;
  ledgers.push(...EDGES.flatMap((rows) => [rows, rows, rows, rows]));
  const folders = ledgers.map((rows, at) => write(base, at, rows));
  const expected = python(script, base, {
    ledgers: folders.length,
    catalogs: catalogs.map(({ folder }) => folder),
    preferences: PREFERENCES,
    now: NOW.map((at) => at.replace("Z", "+00:00")),
    models: MODELS,
    efforts: EFFORTS,
    tiers: TIERS,
  }) as unknown[];
  const seen = new Set<string>();
  folders.forEach((folder, at) => {
    const preferences = PREFERENCES[at % PREFERENCES.length] ?? {};
    const settings = calibrationSettings(asYaml({ preferences }));
    const { folder: root, catalog } = catalogs[at % catalogs.length] ?? assert.fail();
    const now = Date.parse(NOW[at % NOW.length] ?? NOW[0]) * 1000;
    const fit = rankingFit(rowsOf(folder), catalog, settings, { ...options(root), now });
    const got = fit && {
      covered: fit.covered,
      discounts: [...fit.discounts]
        .map(([key, n]) => [...(JSON.parse(key) as unknown[]), n])
        .toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1)),
      estimates: MODELS.flatMap((model) =>
        EFFORTS.flatMap((effort) =>
          TIERS.map((tier) => {
            const e = fit.estimate(model, effort, tier);
            if (e.n > 0 && at < later) seen.add("local");
            const { weight, raw, rates, baseline, secondary, lineageFrom, score } = e;
            return [e.n, weight, raw, rates, baseline, secondary, lineageFrom, score];
          }),
        ),
      ),
    };
    seen.add(got ? `covered ${got.covered}` : "none");
    if (got && got.discounts.length > 0) seen.add("discount");
    assert.deepEqual(got ?? null, expected[at], `ledger ${at}`);
  });
  const reached = ["covered false", "covered true", "discount", "local", "none"];
  assert.deepEqual([...seen].toSorted(), reached);
});
