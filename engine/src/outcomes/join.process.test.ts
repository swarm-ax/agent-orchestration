import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";

import { rowsOf } from "../host/ledger.ts";
import { loadCatalog, norm, resolver } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { joinAttempts, type Attempt, type Canonical, type Row } from "./entry.ts";

// Differential parity: Python's `Evidence` and the join read the same synthetic ledgers.
const base = mkdtempSync(join(tmpdir(), "outcome-join-"));
after(() => rmSync(base, { recursive: true, force: true }));

const now = Date.parse("2026-12-10T00:00:00Z") * 1000;
const aliases = new Map([["orchard-old", "orchard"]]);
const match = resolver(loadCatalog(skillFile("catalog.yaml"), join(base, "assets.yaml")));
const canonical: Canonical = (raw) => {
  if (raw === null) return null;
  const id = match(raw, true, true)[0]?.get("id");
  return typeof id === "string" ? id : norm(raw) || null;
};

const python = String.raw`
import json, os, sys
os.environ["AO_LEDGER_CACHE"] = "0"
sys.path.insert(0, sys.argv[1])
import orch as core
from datetime import datetime, timezone
outcomes = core._sibling_module("orch_outcomes")
history = core._sibling_module("orch_selection_history")
catalog = core.load_catalog_with_local(core.DEF_CATALOG, os.path.join(sys.argv[2], "assets.yaml"))
canonical = outcomes._outcome_resolver(core, catalog)
EPOCH = datetime(1970, 1, 1, tzinfo=timezone.utc)
def us(value):
    if value is None:
        return None
    delta = value - EPOCH
    return (delta.days * 86400 + delta.seconds) * 1000000 + delta.microseconds
out = []
for index in range(int(sys.argv[3])):
    rows = history.ranking_rows(core, os.path.join(sys.argv[2], str(index), "ledger.jsonl"))
    now = datetime(2026, 12, 10, tzinfo=timezone.utc)
    evidence = outcomes.Evidence(core, {"orchard-old": "orchard"}, canonical, rows, now, 24)
    out.append([{
        "rung": list(a.rung()), "item": list(a.item), "order": a.order, "complexity": a.complexity,
        "risk": a.risk, "run": a.run, "selection": a.selection, "start": us(a.start), "dispatch": us(a.dispatch),
        "complete": [us(a.complete[0]), dict(a.complete[1])] if a.complete else None,
        "reviews": [[[*item, last], us(s), dict(r)] for (item, last), (s, r) in a.reviews.items()],
        "escalations": [list(e) for e in a.escalations], "rework": a.rework,
        "closed": us(a.closed), "closeReason": a.close_reason, "workerRuns": sorted(a.worker_runs),
        "initialRun": a.initial_run, "activity": us(a.activity), "evidenceAt": us(a.evidence_at),
        "versionAt": us(a.version_at),
    } for a in evidence.attempts])
json.dump(out, sys.stdout)
`;

const shown = (a: Attempt) => ({
  rung: a.rung,
  item: [a.item.repo, a.item.ref],
  order: a.order,
  complexity: a.complexity,
  risk: a.risk,
  run: a.run,
  selection: a.selection,
  start: a.start,
  dispatch: a.dispatch,
  complete: a.complete ? [a.complete.stamp, a.complete.row] : null,
  reviews: [...a.reviews].map(([key, { stamp, row }]) => [JSON.parse(key) as unknown, stamp, row]),
  escalations: a.escalations,
  rework: a.rework,
  closed: a.closed,
  closeReason: a.closeReason,
  workerRuns: [...a.workerRuns].toSorted(),
  initialRun: a.initialRun,
  activity: a.activity,
  evidenceAt: a.evidenceAt,
  versionAt: a.versionAt,
});

/** A small fixed pool per field, so rows collide on items, runs, rungs and heads. */
function ledger(seed: number): Row[] {
  let state = seed * 2654435761 + 1;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
  const events = ["select", "select", "review-round", "review-round", "complete", "complete"];
  events.push("escalate", "friction", "stalled-tick", "dispatch-check", "gate", "usage");
  events.push("capacity", "review-cap", "ReviewFindingAdjudicated", "quota-sample", "failure");
  events.push("select-receipt", "select-receipt");
  const rung = ["codex:gpt-6-2-sol@low", "claude/claude-opus-5-5 @ high", "codex:other@max", "x"];
  const model = ["gpt-6-2-sol", "claude-opus-5-5", "other model", undefined];
  const effort = ["low", "high", "HIGH", undefined];
  const run = ["r1", "r2", "r3", "bad run", undefined, undefined];
  const two = (value: number): string => String(value).padStart(2, "0");
  return Array.from({ length: 4 + next(24) }, () => {
    // Mostly in the past, some in the future, spread enough for attempts to expire.
    const at = `2026-12-${two(pick([1, 1, 2, 3, 5, 9, 11]))}T${two(next(24))}:${two(next(4) * 15)}`;
    const event = pick(events);
    const row: Row = {
      event,
      ts: pick([`${at}:00+00:00`, `${at}:00Z`, `${at}:00.5+01:00`, at, "soon"]),
      repo: pick(["orchard", "orchard", "/x/orchard-old", "grove", ""]),
      ref: pick(["item-1", "item-1", " item-1 ", "item-2", 7]),
      role: pick(["implementer", "implementer", undefined, "reviewer"]),
      run_id: pick(run),
      worker_run: pick([...run, undefined, undefined]),
      provider: pick(["codex", "claude", undefined]),
      model: pick(model),
      effort: pick(effort),
      effective: pick([...rung, undefined, undefined, undefined]),
      complexity: pick(["standard", "hard", undefined]),
      risk: pick(["low", "high", undefined]),
      // Fields `_compact` keeps for some events and drops for others.
      exact_run: pick([undefined, undefined, true]),
      ref_identity: pick([undefined, "i-1"]),
      base: pick([undefined, undefined, "c0"]),
      extra: pick([undefined, "kept nowhere"]),
      cap_cycle: pick([undefined, undefined, 0, 2]),
      dirty: pick([undefined, false]),
      evidence: pick([undefined, "note"]),
    };
    if (event === "review-round")
      Object.assign(row, {
        implementer: pick([...model, "gpt-6-2-sol"]),
        implementer_run: pick(run),
        implementer_effort: pick(effort),
        result: pick(["clean", "clean", "findings", "regression"]),
        head: pick(["a1", "b2", undefined]),
        scope: pick([undefined, undefined, "range-diff"]),
        full_rebase: pick([undefined, undefined, true]),
      });
    if (event === "complete") {
      row.outcome = pick(["ok", "ok", "rework", "stall", "failed", "incomplete", "odd"]);
      row.failure_class = pick([undefined, undefined, "context-cap", "regression"]);
    }
    if (event === "escalate") {
      Object.assign(row, { from: pick(rung), to: pick(rung), cause: pick(["rework", "stuck"]) });
    }
    // A tick without a repository joins the only one that knows its ref.
    if (event === "stalled-tick" && next(2) === 0) delete row.repo;
    if (event === "friction") row.failure_class = pick(["context-cap", "context-cap", "tool"]);
    if (event === "stalled-tick") row.classification = pick(["stalled", "stalled", "busy"]);
    if (event === "dispatch-check") {
      Object.assign(row, { result: pick(["ok", "ok", "mismatch"]), verified: pick([true, false]) });
      row.executed_model = pick(["gpt-6-2-sol-20261101", undefined]);
    }
    return row;
  });
}

const of = (event: string, day: string, extra: Row = {}): Row => ({
  event,
  ts: `2026-12-${day}+00:00`,
  repo: "orchard",
  ref: "item-9",
  ...extra,
});
const rung = { provider: "codex", model: "gpt-6-2-sol", effort: "low" };

const receipt = (day: string, extra: Row = {}): Row =>
  of("select-receipt", day, { run_id: "sel-1", ...rung, ...extra });
const binding = (day: string, extra: Row = {}): Row =>
  of("select", day, { run_id: "sel-1", worker_run: "w-1", ...rung, ...extra });
const tick = (extra: Row = {}): Row => ({
  ...of("stalled-tick", "01T12:00:00", { classification: "stalled" }),
  repo: undefined,
  ...extra,
});

/** Edges the random ledgers rarely hit. */
const EDGES: Row[][] = [
  // A review without a run takes the position of its row, counted from zero.
  [of("review-round", "01T10:00:00", { implementer: "gpt-6-2-sol", result: "findings" })],
  // Ranked rows the join ignores take a position too.
  [
    of("capacity", "01T09:00:00", rung),
    of("complete", "01T09:30:00", { ...rung, role: "reviewer", outcome: "ok" }),
    of("select", "01T09:40:00", { ...rung, role: "reviewer", base: "c0" }),
    of("review-round", "01T10:00:00", { implementer: "gpt-6-2-sol", result: "findings" }),
  ],
  // Digits outside ASCII make no timestamp.
  [{ ...of("select", "01T10:00:00", rung), ts: "2026-12-01T10:00:00.\uff11Z" }],
  [{ ...of("select", "01T10:00:00", rung), ts: "2026-12-01T10:00:00+00:0\u0660" }],
  // A gap of exactly the continuation window keeps the attempt; a second more closes it.
  [of("select", "01T10:00:00", rung), of("select", "02T10:00:00", rung)],
  [of("select", "01T10:00:00", rung), of("select", "02T10:00:01", rung)],
  // A completion without a run ends the attempt its clean review closed.
  [
    of("select", "01T10:00:00", rung),
    of("review-round", "01T11:00:00", { implementer: "gpt-6-2-sol", result: "clean" }),
    of("complete", "01T12:00:00", { ...rung, outcome: "ok" }),
  ],
  // A receipt takes its binding's fields, and the turn logged again is dropped.
  [
    receipt("01T10:00:00", { complexity: "standard" }),
    binding("01T11:00:00", { risk: "low", executed_model: "gpt-6-2-sol-20261101" }),
    of("select", "01T11:30:00", { run_id: "w-1", ...rung, effort: "high" }),
  ],
  // A receipt logged after its binding, or for another ref, stays its own turn.
  [binding("01T10:00:00"), receipt("01T11:00:00")],
  [receipt("01T10:00:00", { ref: "item-8" }), binding("01T11:00:00")],
  [receipt("01T10:00:00", { ref: null }), binding("01T11:00:00")],
  // A tick without a repository joins the only owner of its ref, never one of two.
  [of("select", "01T10:00:00", rung), tick()],
  [
    of("select", "01T10:00:00", rung),
    of("select", "01T10:30:00", { ...rung, repo: "grove" }),
    tick(),
  ],
  [of("select", "01T10:00:00", rung), tick({ repo: "grove" })],
  [of("select", "01T10:00:00", rung), tick({ repo: "" })],
];

function write(index: number, rows: Row[]): string {
  const folder = join(base, String(index));
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "ledger.jsonl"),
    rows.map((row) => JSON.stringify(row) + "\n").join(""),
  );
  return folder;
}

const joined = (folder: string) =>
  joinAttempts(rowsOf(folder), { aliases, canonical, now, continuationHours: 24 });

const CASES = 600;

void test("the join matches Python's attempts over synthetic ledgers", () => {
  const ledgers = Array.from({ length: CASES }, (_, index) => ledger(index + 1));
  const folders = [...ledgers, ...EDGES].map((rows, index) => write(index, rows));
  const scripts = skillFile("scripts");
  const done = spawnSync("python3", ["-c", python, scripts, base, String(folders.length)], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
    timeout: 120_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(done.status, 0, done.stderr);
  const expected = JSON.parse(done.stdout) as unknown[][];
  const seen = new Set<string>();
  let attempts = 0;
  folders.forEach((folder, index) => {
    const actual = JSON.parse(JSON.stringify(joined(folder).map(shown))) as ReturnType<
      typeof shown
    >[];
    assert.deepEqual(actual, expected[index], `ledger ${index + 1}`);
    attempts += actual.length;
    for (const a of actual) seen.add(String(a.closeReason));
  });
  // The corpus must reach every way an attempt ends, or parity proves little.
  assert.deepEqual([...seen].toSorted(), ["completion", "gap", "null", "review", "stall"]);
  assert.ok(attempts > CASES, `only ${attempts} attempts`);
});

void test("the join leaves to Python what it does not read yet", () => {
  const at = "2026-12-01T10:00:00+00:00";
  const rows: [Row, string][] = [
    [{ event: "identity-correction", ts: at }, "identity corrections"],
    [{ event: "select", ts: "2026-W49-2", repo: "orchard", ref: "item-1" }, "week date"],
    [{ event: "friction", ts: at, mismatches: ["model"] }, "capability evidence"],
    [{ event: "select", ts: 7, repo: "orchard", ref: "item-1" }, "timestamp"],
  ];
  rows.forEach(([row, reason], index) => {
    const folder = write(CASES + EDGES.length + index, [row]);
    assert.throws(
      () => joined(folder),
      (error: Error) => error.message.includes(reason),
    );
  });
});
