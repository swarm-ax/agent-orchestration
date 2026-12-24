import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { rowsOf } from "../host/ledger.ts";
import { skillFile } from "../skill-dir.ts";
import {
  calibrationDataset,
  calibrationSettings,
  type Row,
  type Sample,
  type Settings,
} from "./entry.ts";
import { asYaml, ledger, of, options, write } from "./synthetic.test.ts";

// Differential parity: Python's `calibration_settings` and `Dataset` against the port.
const base = mkdtempSync(join(tmpdir(), "calibration-samples-"));
after(() => rmSync(base, { recursive: true, force: true }));

const given = options(base);

const python = String.raw`
import json, os, sys
os.environ["AO_LEDGER_CACHE"] = "0"
sys.path.insert(0, sys.argv[1])
import orch as core
from datetime import datetime, timezone
calibration = core._sibling_module("orch_calibration")
history = core._sibling_module("orch_selection_history")
catalog = core.load_catalog_with_local(core.DEF_CATALOG, os.path.join(sys.argv[2], "assets.yaml"))
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
def us(value):
    if value is None:
        return None
    delta = value - EPOCH
    return (delta.days * 86400 + delta.seconds) * 1000000 + delta.microseconds
given = json.load(sys.stdin)
now = datetime(2026, 12, 10, tzinfo=timezone.utc)
settings = []
for preferences in given["preferences"]:
    s = calibration.calibration_settings(core, {"preferences": preferences})
    settings.append([s.mode, s.prior, s.half_life, s.scale, s.max_points, s.margin, s.total_cap,
                     s.coverage, s.cross_cost, s.surcharge, list(s.exclude), s.min_items, s.unreviewed_ok_weight])
datasets = []
for index in range(given["ledgers"]):
    rows = history.ranking_rows(core, os.path.join(sys.argv[2], str(index), "ledger.jsonl"))
    weight = (0, 0.5, 1)[index % 3] if index < given["cases"] else 1
    assets = {"preferences": {"ledger": {"repo_aliases": {"orchard-old": "orchard"}},
                              "selection": {"calibration_unreviewed_ok_weight": weight}}}
    d = calibration.Dataset(core, rows, catalog, assets, now)
    datasets.append({
        "samples": [[us(s.observed), us(s.started), s.provider, s.model, s.effort, s.complexity, s.risk,
                     s.state, s.rounds, s.escalated, us(s.version_at), s.weight_factor, s.soft_value, us(rev)]
                    for s, rev in d.samples],
        "snapshots": [[us(stamp), *key] for stamp, key in d.snapshots],
    })
json.dump({"settings": settings, "datasets": datasets}, sys.stdout)
`;

const PREFERENCES: Record<string, unknown>[] = [
  {},
  { selection: { calibration: "on", calibration_prior_weight: 4, tie_margin: 9 } },
  { selection: { calibration: "maybe", calibration_half_life_days: 0, min_coverage: true } },
  { select: { measured_cost: { enabled: false, window_days: 14 }, tie_margin: 2 } },
  { select: { measured_cost: { enabled: true, window_days: "x", min_items: 5 } } },
  {
    selection: {
      calibration_scale_per_pct: 0.5,
      calibration_max_points: 16,
      total_max_points: 0,
      calibration_cross_cost: "never",
      calibration_emergency_surcharge: 5,
      calibration_exclude: ["codex:gpt-6-2-sol"],
      calibration_unreviewed_ok_weight: 0,
    },
  },
  { selection: { calibration_exclude: ["a", " "] } },
];

const settingsRow = (s: Settings) => [
  s.mode,
  s.prior,
  s.halfLife,
  s.scale,
  s.maxPoints,
  s.margin,
  s.totalCap,
  s.coverage,
  s.crossCost,
  s.surcharge,
  s.exclude,
  s.minItems,
  s.unreviewedOkWeight,
];

const sampleRow = (s: Sample, reverted: number | null) => [
  s.observed,
  s.started,
  s.provider,
  s.model,
  s.effort,
  s.complexity,
  s.risk,
  s.state,
  s.rounds,
  s.escalated,
  s.versionAt,
  s.weightFactor,
  s.softValue,
  reverted,
];

const rung = { provider: "codex", model: "gpt-6-2-sol", effort: "low" };
const tiered = { ...rung, complexity: "standard", risk: "low" };
const turn = (ref: string, day: string, extra: Row = {}): Row[] => [
  of("select", `0${day}T10:00:00`, { ...tiered, ref, ...extra }),
  of("complete", `0${day}T11:00:00`, { ...tiered, ref, outcome: "ok", ...extra }),
];
const reviewed = (ref: string, day: string, result: string): Row[] => [
  ...turn(ref, day),
  of("review-round", `0${day}T11:30:00`, { ref, implementer: rung.model, result }),
];
const revert = (ref: string, at: string): Row => of("revert", at, { ref });

/** A turn that finished exactly 14 days before 4 December. */
const early: Row[] = [
  of("select", "01T10:00:00", { ...tiered, ref: "a", ts: "2026-11-20T10:00:00+00:00" }),
  of("complete", "01T11:00:00", {
    ...tiered,
    ref: "a",
    outcome: "ok",
    ts: "2026-11-20T11:00:00+00:00",
  }),
];

/** Edges the random ledgers rarely hit: soft values after clean, fixed and reverted reviews. */
const EDGES: Row[][] = [
  [...reviewed("a", "1", "clean"), ...reviewed("b", "1", "findings"), ...turn("c", "2")],
  [...reviewed("a", "1", "clean"), revert("a", "02T09:00:00"), ...turn("c", "3")],
  [
    ...reviewed("a", "1", "clean"),
    ...turn("c", "2"),
    revert("a", "03T09:00:00"),
    ...turn("d", "4"),
  ],
  // A revert at the very instant an unreviewed ok is observed does not count before it.
  [...reviewed("a", "1", "clean"), ...turn("c", "2"), revert("a", "02T11:00:00")],
  // A select that ran unverified shows no snapshot change.
  [
    of("select", "01T10:00:00", { ...rung, executed_model: "m-20261001" }),
    of("select", "01T11:00:00", { ...rung, executed_model: "m-20261101", verified: false }),
  ],
  // A dated name ending in a newline still names its snapshot.
  [
    of("select", "01T10:00:00", { ...rung, executed_model: "m-20261001" }),
    of("select", "01T11:00:00", { ...rung, executed_model: "m-20261101\n" }),
  ],
  // The revert window takes both of its ends: the instant of the finish, and 14 days later.
  [...turn("a", "2"), revert("a", "02T11:00:00")],
  [...early, of("revert", "04T11:00:00", { ref: "a" })],
  [...early, of("revert", "04T11:00:00.000001", { ref: "a" })],
  // Of two attempts of an item that end at once, the later one in the ledger takes the revert.
  [
    ...turn("a", "2"),
    ...turn("a", "2", { model: "claude-opus-5-5", provider: "claude" }),
    revert("a", "03T09:00:00"),
  ],
  // Two reverts on one item: each revises one attempt, the latest first.
  [...reviewed("a", "1", "clean"), revert("a", "02T09:00:00"), revert("a", "02T09:00:00")],
];

const CASES = 900;

void test("the settings and the dataset match Python's", () => {
  const ledgers = [...Array.from({ length: CASES }, (_, at) => ledger(at + 1)), ...EDGES];
  const folders = ledgers.map((rows, at) => write(base, at, rows));
  const done = spawnSync("python3", ["-c", python, skillFile("scripts"), base], {
    encoding: "utf8",
    input: JSON.stringify({ preferences: PREFERENCES, ledgers: folders.length, cases: CASES }),
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(done.status, 0, done.stderr);
  const expected = JSON.parse(done.stdout) as { settings: unknown[]; datasets: unknown[] };
  PREFERENCES.forEach((preferences, at) => {
    const assets = asYaml({ preferences });
    assert.deepEqual(settingsRow(calibrationSettings(assets)), expected.settings[at], `set ${at}`);
  });
  const seen = new Set<string>();
  folders.forEach((folder, at) => {
    const found = calibrationDataset(
      rowsOf(folder),
      given,
      at < CASES ? ([0, 0.5, 1][at % 3] as number) : 1,
    );
    const actual = {
      samples: found.samples.map(([sample, reverted]) => sampleRow(sample, reverted)),
      snapshots: found.snapshots,
    };
    assert.deepEqual(actual, expected.datasets[at], `ledger ${at}`);
    for (const [sample, reverted] of found.samples) {
      seen.add(`state ${sample.state}`);
      if (reverted !== null) seen.add("reverted");
      if (sample.softValue !== null) seen.add("soft");
    }
    if (found.snapshots.length > 0) seen.add("boundary");
  });
  const reached = ["boundary", "reverted", "soft", "state 0", "state 1", "state 2", "state null"];
  assert.deepEqual([...seen].toSorted(), reached);
});

void test("a measured cost minimum the reader cannot type is left to Python", () => {
  const assets = asYaml({ preferences: { select: { measured_cost: { min_items: 3 } } } });
  assert.throws(
    () => calibrationSettings(assets),
    (error: Error) => error.message.includes("minimum"),
  );
});
