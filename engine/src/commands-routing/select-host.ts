// What a reviewer `select` loads from the host before it ranks: the assets and catalog `check`
// reads, the ledger rows Python parses, and the clock. Read only.
import { dirname, join, resolve as absolute } from "node:path";

import { stamped } from "../commands/ops/check-followups.ts";
import { checkedAssets } from "../commands/ops/check.ts";
import type { YamlMap, YamlValue } from "../core/yaml.ts";
import { entriesOf, retention, type Row } from "../host/ledger.ts";
import * as models from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { assetsPresent } from "./assets-shape.ts";
import { markOf, type Mark } from "./ledger-mark.ts";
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
  /** Where the read of `rows` began: what was appended since is read under the reviews lock. */
  mark: Mark;
};

function ledgerRows(folder: string): Row[] {
  const hold = retention();
  const rows: Row[] = [];
  for (const [, row, chars] of entriesOf(folder, EVENTS)) {
    if (!KEPT.has(row["event"])) continue;
    hold(chars);
    rows.push(row);
  }
  return rows;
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

function read(env: RoutingEnv): SelectHost {
  const given = env.assetsPath;
  // A `..` after a symlink, or a trailing slash, names another file for Python than here.
  if (given.endsWith("/") || `${env.cwd}/${given}`.split("/").includes(".."))
    deferNow("assets path form");
  if (!assetsPresent(env)) deferNow("no assets file");
  const path = absolute(env.cwd, given);
  // Time zero: Python's `select` says nothing about a stale catalog index, which `check` does.
  const { assets, local } = checkedAssets(path, 0, false);
  if (!dated(assets.get("followups"))) deferNow("an undated follow-up would be written");
  // `check` reads the pinned file unmarked; the loader marks which entries the user vouches for.
  const catalog =
    local?.catalog ?? models.loadCatalog(skillFile("catalog.yaml"), path, () => undefined);
  const folder = dirname(path);
  const mark = markOf(join(folder, "ledger.jsonl"));
  return {
    assets,
    catalog,
    resolve: models.resolver(catalog),
    now: { ms: Date.now(), offsetMinutes: -new Date().getTimezoneOffset() },
    plansDir: join(folder, "plans"),
    rows: ledgerRows(folder),
    mark,
  };
}

export function loadSelectHost(env: RoutingEnv): SelectHost {
  try {
    return read(env);
  } catch (error) {
    // The readers throw their own defers, and a failed read is Python's to report.
    return deferNow(error instanceof Error ? error.message : "state Python cannot read");
  }
}
