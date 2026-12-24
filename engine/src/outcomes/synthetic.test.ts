// Synthetic ledgers for the outcome differentials: small fixed pools per field, so rows collide.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { loadCatalog, norm, resolver } from "../reviewer-selection/entry.ts";
import type { Catalog } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import type { Canonical, JoinOptions, Row } from "./entry.ts";

/** The shipped catalog with the `catalog.local.yaml` of `base`. */
export const catalogOf = (base: string): Catalog =>
  loadCatalog(skillFile("catalog.yaml"), join(base, "assets.yaml"));

/** Run Python's side over the skill's scripts and `base`, and read its JSON. */
export function python(code: string, base: string, input: unknown): unknown {
  const done = spawnSync("python3", ["-c", code, skillFile("scripts"), base], {
    encoding: "utf8",
    input: JSON.stringify(input),
    maxBuffer: 256 * 1024 * 1024,
    timeout: 120_000,
    env: { ...process.env, PYTHONDONTWRITEBYTECODE: "1" },
  });
  assert.equal(done.status, 0, done.stderr);
  return JSON.parse(done.stdout) as unknown;
}

/** The join options both languages use, with the shipped catalog and no local one. */
export function options(base: string): JoinOptions {
  const match = resolver(catalogOf(base));
  const canonical: Canonical = (raw) => {
    if (raw === null) return null;
    const id = match(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : norm(raw) || null;
  };
  const aliases = new Map([["orchard-old", "orchard"]]);
  const now = Date.parse("2026-12-10T00:00:00Z") * 1000;
  return { aliases, canonical, now, continuationHours: 24 };
}

/** A small fixed pool per field, so rows collide on items, runs, rungs and heads. */
export function ledger(seed: number): Row[] {
  let state = seed * 2654435761 + 1;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
  const events = ["select", "select", "review-round", "review-round", "complete", "complete"];
  events.push("escalate", "friction", "stalled-tick", "dispatch-check", "gate", "usage");
  events.push("select-receipt", "select-receipt", "revert");
  events.push("capacity", "review-cap", "ReviewFindingAdjudicated", "quota-sample", "failure");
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
        red_ci: pick([undefined, undefined, true]),
        finding_classes: pick([undefined, {}, [], { security: 1 }, { "follow-up": 2 }, { x: 0 }]),
      });
    if (event === "complete") {
      row.outcome = pick(
        "ok ok ok rework stall failed incomplete blocked-design quota odd".split(" "),
      );
      row.failure_class = pick([undefined, undefined, "context-cap", "regression"]);
    }
    if (event === "escalate") {
      Object.assign(row, { from: pick(rung), to: pick(rung), cause: pick(["rework", "stuck"]) });
    }
    // A select may name the dated snapshot that ran.
    if (event === "select" && next(3) === 0)
      row.executed_model = pick(["m-20261101", "m-2026-12-01", "m-20261340", "m-20261101\n"]);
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

export const of = (event: string, day: string, extra: Row = {}): Row => ({
  event,
  ts: `2026-12-${day}+00:00`,
  repo: "orchard",
  ref: "item-9",
  ...extra,
});

export function write(base: string, index: number, rows: Row[]): string {
  const folder = join(base, String(index));
  mkdirSync(folder, { recursive: true });
  writeFileSync(
    join(folder, "ledger.jsonl"),
    rows.map((row) => JSON.stringify(row) + "\n").join(""),
  );
  return folder;
}

const yaml = (value: unknown): YamlValue => {
  if (Array.isArray(value)) return value.map(yaml);
  return value !== null && typeof value === "object"
    ? new Map(Object.entries(value).map(([key, item]) => [key, yaml(item)]))
    : (value as YamlValue);
};

/** A plain object as the YAML reader would give it. */
export const asYaml = (value: object): YamlMap => yaml(value) as YamlMap;

export const TIERS = [
  ["standard", "low"],
  ["standard", "high"],
  ["hard", "high"],
] as const;

export const rung = { provider: "codex", model: "gpt-6-2-sol", effort: "low" };
const tiered = { ...rung, complexity: "standard", risk: "low" };
export const turn = (ref: string, extra: Row = {}): Row[] => [
  of("select", "02T10:00:00", { ...tiered, ref, ...extra }),
  of("complete", "02T11:00:00", { ...tiered, ref, outcome: "ok", ...extra }),
];

const RUNGS = ["gpt-6-2-sol", "claude-opus-5-5", "other-model", "lone-model", "self-model"];

/** Many finished, tiered turns, so tiers, rungs and predecessors have weight to compare. */
export function dense(seed: number): Row[] {
  let state = seed * 2654435761 + 1;
  const next = (n: number): number => {
    state = (state * 48271) % 2147483647;
    return state % n;
  };
  const pick = <T>(values: readonly T[]): T => values[next(values.length)] as T;
  const days = 2 + next(5);
  return Array.from({ length: 2 + next(30) }, (_, turnAt): Row[] => {
    const ref = `item-${turnAt}`;
    const [complexity, risk] = pick(TIERS);
    const model = pick(RUNGS.slice(0, 2 + next(4)));
    const own = { ref, model, effort: pick(["low", "low", "high"]), provider: "codex" };
    const tier = next(9) === 0 ? {} : { complexity, risk };
    const day = `0${1 + next(days)}`;
    const rows = [
      of("select", `${day}T10:00:00`, { ...own, ...tier }),
      of("complete", `${day}T11:00:00`, {
        ...own,
        ...tier,
        outcome: pick(["ok", "ok", "ok", "failed", "rework"]),
      }),
    ];
    if (next(2) === 0)
      rows[0] = {
        ...rows[0],
        executed_model: pick(["m-20261001", "m-20261101", "m-20261201"]),
      };
    // A receipt logged before its binding dates the model version that answered.
    if (next(4) === 0) {
      const run = `sel-${turnAt}`;
      rows[0] = { ...rows[0], run_id: run, worker_run: `w-${turnAt}` };
      rows.unshift(of("select-receipt", "01T00:00:00", { ...own, ...tier, run_id: run }));
    }
    const result = pick(["clean", "clean", "findings", undefined]);
    for (let round = 0; result !== undefined && round <= next(3); round += 1)
      rows.push(
        of("review-round", `${day}T1${2 + round}:00:00`, {
          ref,
          implementer: model,
          result: round === 0 ? result : "clean",
          head: `h${round}`,
        }),
      );
    if (next(6) === 0) rows.push(of("revert", `0${1 + next(days + 2)}T00:00:00`, { ref }));
    return rows;
  }).flat();
}
