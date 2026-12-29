import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { guarded, handled } from "../commands/shared/result.ts";
import { rowsOf } from "../host/ledger.ts";
import {
  calibrationDataset,
  calibrationFit,
  calibrationSettings,
  roundHalfEven,
  type Row,
} from "./entry.ts";
import { modelsById } from "./fit.ts";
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

// Differential parity: Python's `Dataset.fit(now)` and `Fit.estimate` against the port.
const base = mkdtempSync(join(tmpdir(), "calibration-fit-"));
after(() => rmSync(base, { recursive: true, force: true }));

/** A predecessor, an unsure model, dated and undated epochs, and predecessors that do not count. */
const LOCAL = `models:
  - id: gpt-6-2-sol
    replaces: claude-opus-5-5
    prior_epoch: "2026-12-03"
  - id: claude-opus-5-5
    confidence: low
    prior_epoch: 2026-12-03
  - id: other-model
    rating: estimated
    replaces: gpt-6-2-sol
    prior_epoch: "2026-13-01"
  - id: lone-model
    replaces: gpt-6-2-sol
    prior_epoch: "2026-12-30"
  - id: self-model
    replaces: self-model
`;
writeFileSync(join(base, "catalog.local.yaml"), LOCAL);
const given = options(base);
const catalog = catalogOf(base);

const MODELS = ["gpt-6-2-sol", "claude-opus-5-5", "other-model", "lone-model", "self-model", "x"];
const EFFORTS = ["low", "high", "max"];
const NOW = ["2026-12-03T00:00:00Z", "2026-12-10T00:00:00Z"] as const;
const PREFERENCES = [
  {},
  {
    selection: {
      calibration_prior_weight: 1.5,
      calibration_half_life_days: 2,
      min_coverage: 0,
      calibration_unreviewed_ok_weight: 1,
    },
  },
];

const script = String.raw`
import json, os, sys
os.environ["AO_LEDGER_CACHE"] = "0"
sys.path.insert(0, sys.argv[1])
import orch as core
from datetime import datetime
calibration = core._sibling_module("orch_calibration")
history = core._sibling_module("orch_selection_history")
catalog = core.load_catalog_with_local(core.DEF_CATALOG, os.path.join(sys.argv[2], "assets.yaml"))
given = json.load(sys.stdin)
out = []
for index in range(given["ledgers"]):
    rows = history.ranking_rows(core, os.path.join(sys.argv[2], str(index), "ledger.jsonl"))
    assets = {"preferences": dict(given["preferences"][index % 2], ledger={"repo_aliases": {"orchard-old": "orchard"}})}
    now = datetime.fromisoformat(given["now"][index % 4 // 2])
    fit = calibration.Dataset(core, rows, catalog, assets, datetime.fromisoformat(given["now"][1])).fit(now)
    estimates = []
    for model in given["models"]:
        for effort in given["efforts"]:
            for tier in given["tiers"]:
                e = fit.estimate(model, effort, tuple(tier))
                estimates.append([e.n, e.weight, list(e.raw), list(e.rates), list(e.baseline), list(e.secondary),
                                  e.lineage_from, e.score])
    out.append({"covered": fit.covered, "discounts": sorted(([*key, n] for key, n in fit.discounts.items()), key=lambda r: json.dumps(r, separators=(",", ":"))),
                "estimates": estimates})
json.dump(out, sys.stdout)
`;

/** Edges: a revert exactly at `now`, and halves that round to even. */
const EDGES: Row[][] = [
  [...turn("a"), of("revert", "03T00:00:00", { ref: "a" })],
  [...turn("a"), ...turn("b", { outcome: "failed" }), ...turn("c", { effort: "high" })],
  [
    of("select", "02T10:00:00", { ...rung, ref: "a" }),
    of("complete", "02T11:00:00", { ...rung, ref: "a", outcome: "ok" }),
  ],
];

const CASES = 400;
const DENSE = 400;

void test("the fit and its estimates match Python's", () => {
  const ledgers = [
    ...Array.from({ length: CASES }, (_, at) => ledger(at + 1)),
    ...Array.from({ length: DENSE }, (_, at) => dense(at + 1)),
    ...EDGES,
  ];
  const folders = ledgers.map((rows, at) => write(base, at, rows));
  const expected = python(script, base, {
    ledgers: folders.length,
    preferences: PREFERENCES,
    now: NOW.map((at) => at.replace("Z", "+00:00")),
    models: MODELS,
    efforts: EFFORTS,
    tiers: TIERS,
  }) as unknown[];
  const seen = new Set<string>();
  folders.forEach((folder, at) => {
    const settings = calibrationSettings(asYaml({ preferences: PREFERENCES[at % 2] ?? {} }));
    const dataset = calibrationDataset(rowsOf(folder), given, settings.unreviewedOkWeight);
    const now = Date.parse(NOW[Math.floor((at % 4) / 2)] ?? NOW[0]) * 1000;
    const fit = calibrationFit(dataset, catalog, settings, now);
    const estimates = MODELS.flatMap((model) =>
      EFFORTS.flatMap((effort) =>
        TIERS.map((tier) => {
          const e = fit.estimate(model, effort, tier);
          if (e.lineageFrom !== null) seen.add("lineage");
          if (e.n > 0) seen.add("local");
          return [e.n, e.weight, e.raw, e.rates, e.baseline, e.secondary, e.lineageFrom, e.score];
        }),
      ),
    );
    if (fit.discounts.size > 0) seen.add("discount");
    seen.add(`covered ${fit.covered}`);
    const discounts = [...fit.discounts]
      .map(([key, n]) => [...(JSON.parse(key) as unknown[]), n])
      .toSorted((a, b) => (JSON.stringify(a) < JSON.stringify(b) ? -1 : 1));
    assert.deepEqual({ covered: fit.covered, discounts, estimates }, expected[at], `ledger ${at}`);
  });
  const reached = ["covered false", "covered true", "discount", "lineage", "local"];
  assert.deepEqual([...seen].toSorted(), reached);
});

void test("halves round as Python's `round` does", () => {
  const values = [-1.5, -0.5, 0, 0.5, 1.5, 2.5, 2.4, 2.6, 7.5];
  assert.deepEqual(values.map(roundHalfEven), [-2, 0, 0, 0, 2, 2, 2, 3, 8]);
});

void test("catalog IDs keep scalar key types and refuse missing or unhashable IDs", () => {
  const found = modelsById(
    asYaml({
      models: [
        { id: 1, name: "numeric" },
        { id: true, name: "same numeric key" },
        { id: "1", name: "textual" },
        { id: null, name: "null" },
      ],
    }),
  );
  assert.equal(found.get(1)?.get("name"), "same numeric key");
  assert.equal(found.get("1")?.get("name"), "textual");
  assert.equal(found.get(null)?.get("name"), "null");
  for (const model of [{}, { id: [] }, { id: {} }]) {
    const result = guarded(() => {
      modelsById(asYaml({ models: [model] }));
      return handled(0, []);
    });
    assert.deepEqual(
      result,
      handled(1, [
        "error: invalid model ID",
        "action: give every model in the catalog a text id and rerun",
      ]),
    );
  }
});
