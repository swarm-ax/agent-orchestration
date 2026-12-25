// What a reviewer `select` loads from the host before it ranks: the assets and catalog `check`
// reads, the ledger rows Python parses, and the clock. Read only.
import { dirname, join, resolve as absolute } from "node:path";

import { stamped } from "../commands/ops/check-followups.ts";
import { checkedAssets } from "../commands/ops/check.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { entriesOf, retention, type Row } from "../host/ledger.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { assetsPresent, requireReadablePolicy } from "./assets-shape.ts";
import { inputsOf, markOf, type Mark } from "./ledger-mark.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

/**
 * `_PARSED_EVENT_BYTES` in `orch_selection_history.py`, plus the `instance-hold` rows the instance
 * cap scan reads to release a slot. Usage and gate rows are not among them.
 */
const EVENTS: readonly string[] = [
  "ReviewFindingAdjudicated",
  "capacity",
  "select",
  "review-round",
  "review-cap",
  "escalate",
  "complete",
  "friction",
  "failure",
  "stalled-tick",
  "select-receipt",
  "dispatch-check",
  "revert",
  "quota-sample",
  "implementation",
  "identity-correction",
  "self-review",
  "select-floor",
  "instance-hold",
  "merge-review-chain",
  "dispatch",
  "dispatch-hold",
  "dispatch-exempt",
  "scope",
  "plan",
];
const KEPT = new Set<unknown>(EVENTS);
/** The skill's other events but usage and gate: no ranking reads them, a hold's identity does. */
const UNRANKED: readonly string[] = [
  "filing",
  "report",
  "retro",
  "retro-upstream",
  "board-nudge",
  "capacity-success",
  "handback-receipt",
  "ReviewRoundRecorded",
];
const ASIDE = new Set<unknown>(UNRANKED);

export type SelectHost = {
  /** The file as written: the ledger's cooldowns are not laid onto it yet. */
  assets: YamlMap;
  catalog: models.Catalog;
  resolve: models.Resolve;
  /** Python reads a time without an offset in the local zone. */
  now: models.Now;
  plansDir: string;
  /** Every row of an event in `EVENTS`, whole and in file order. */
  rows: readonly Row[];
  /** The same for `UNRANKED`, kept apart so that `rows` stays what Python ranks from. */
  unranked: readonly Row[];
  /** Where the read of `rows` began: what was appended since is read under the reviews lock. */
  mark: Mark;
  /** The checkouts the call reads and their `inputsOf`, taken before anything is read. */
  roots: readonly string[];
  inputs: string;
};

function ledgerRows(folder: string, env: RoutingEnv["env"]): Pick<SelectHost, "rows" | "unranked"> {
  const hold = retention();
  const [rows, unranked]: [Row[], Row[]] = [[], []];
  // Every line is parsed: one Python cannot read holds the call.
  // Under another integer limit Python may refuse a row `JSON.parse` takes: read every row whole.
  const keeps =
    env["PYTHONINTMAXSTRDIGITS"] === undefined
      ? (event: unknown): boolean => KEPT.has(event) || ASIDE.has(event)
      : undefined;
  for (const [, row, chars] of entriesOf(folder, undefined, true, keeps)) {
    const event = row["event"];
    if (!KEPT.has(event) && !ASIDE.has(event)) continue;
    hold(chars);
    (KEPT.has(event) ? rows : unranked).push(row);
  }
  return { rows, unranked };
}

/** Python writes a date onto a follow-up that has none. */
function dated(followups: YamlValue | undefined): boolean {
  if (!Array.isArray(followups)) return true;
  return followups.every(
    (entry) =>
      entry instanceof Map &&
      ["recorded_at", "after", "seen_at"].some((key) => stamped(entry.get(key) ?? null)),
  );
}

/** Python stops on a policy it cannot read, under `--repo-dir` too and with no round there. */
function requireReadable(roots: readonly string[]): void {
  try {
    for (const root of roots) requireReadablePolicy(root);
  } catch {
    deferNow("repository policy cannot be read");
  }
}

/** A stop the call can decide before the ledger is read, which costs most of the load. */
export type Early = (host: Pick<SelectHost, "assets" | "plansDir">, ledger: string) => void;

function read(env: RoutingEnv, repoDir: string, early: Early | undefined): SelectHost {
  const given = env.assetsPath;
  // A `..` after a symlink, or a trailing slash, names another file for Python than here.
  if (given.endsWith("/") || `${env.cwd}/${given}`.split("/").includes(".."))
    deferNow("assets path form");
  if (!assetsPresent(env)) deferNow("no assets file");
  const path = absolute(env.cwd, given);
  const roots = [env.repoRoot, repoDir === "" ? "" : absolute(env.cwd, repoDir)].filter(
    (root) => root !== "",
  );
  requireReadable(roots);
  const inputs = inputsOf(path, roots, env.env);
  // Time zero: Python's `select` says nothing about a stale catalog index, which `check` does.
  const { assets, local } = checkedAssets(path, 0, false);
  if (!dated(assets.get("followups"))) deferNow("an undated follow-up would be written");
  // `check` reads the pinned file unmarked; the loader marks which entries the user vouches for.
  const catalog =
    local?.catalog ?? models.loadCatalog(skillFile("catalog.yaml"), path, () => undefined);
  const folder = dirname(path);
  const [plansDir, active] = [join(folder, "plans"), join(folder, "ledger.jsonl")];
  early?.({ assets, plansDir }, active);
  const mark = markOf(active);
  const ledger = ledgerRows(folder, env.env);
  return {
    assets,
    catalog,
    resolve: models.resolver(catalog),
    now: { ms: Date.now(), offsetMinutes: -new Date().getTimezoneOffset() },
    plansDir,
    rows: ledger.rows,
    unranked: ledger.unranked,
    mark,
    roots,
    inputs,
  };
}

export function loadSelectHost(env: RoutingEnv, repoDir = "", early?: Early): SelectHost {
  try {
    return read(env, repoDir, early);
  } catch (error) {
    // The readers throw their own defers, and a failed read is Python's to report.
    return deferNow(error instanceof Error ? error.message : "state Python cannot read");
  }
}
