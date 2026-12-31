import { calibrated, cooled } from "../../commands-routing/history.ts";
import type { Context, Scan } from "../../commands-routing/rank.ts";
import type { YamlMap } from "../../core/entry.ts";
import * as models from "../../reviewer-selection/entry.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { deferNow } from "../shared/result.ts";
import type { Now } from "./exhaust-reset.ts";

export type Flags = ReadonlyMap<string, string>;
export type Row = Record<string, unknown>;
const value = (flags: Flags, key: string): string => flags.get(key) ?? "";
export const COMPLEXITY = ["trivial", "standard", "hard", "frontier"];

export type Selection = {
  vals: Flags;
  catalog: models.Catalog;
  now: Now;
  ledger: string;
  cwd: string;
  path: string;
};

const INERT = new Set([
  "select",
  "select-receipt",
  "review-round",
  "gate",
  "usage",
  "handback-receipt",
  "retro",
]);

const emptyList = (v: unknown): boolean =>
  v === undefined || v === null || (Array.isArray(v) && v.length === 0);

function selectionHistory(
  path: string,
  single: boolean,
  capacity?: Row,
): { capacity: Row[]; all: Row[] } {
  const rows: Row[] = [];
  const all: Row[] = [];
  for (const { text } of ledgerLines(path)) {
    if (text.trim() === "") continue;
    let row: Row | null;
    try {
      row = JSON.parse(text) as Row | null;
    } catch {
      deferNow("selection history needs Python");
    }
    if (!row || typeof row !== "object" || Array.isArray(row))
      deferNow("selection history needs Python");
    all.push(row);
    if (row.event === "capacity") rows.push(row);
    else if (
      single &&
      (INERT.has(String(row.event)) ||
        (row.event === "complete" && row.outcome === "ok" && row.findings === 0) ||
        (row.event === "dispatch-check" &&
          row.result === "match" &&
          emptyList(row.mismatches) &&
          emptyList(row.missing)))
    )
      continue;
    else if (row.event !== "friction" && row.event !== "capacity-success")
      deferNow("selection history needs Python");
  }
  if (capacity !== undefined) rows.push(capacity);
  return { capacity: rows, all };
}

export function selectionContext(
  input: Selection,
  assets: YamlMap,
  single: boolean,
  capacity?: Row,
): { context: Context; history: Row[]; poolId: (provider: string) => string } {
  const { vals, catalog, now, ledger } = input;
  const orchestrator = vals.has("--self") || vals.get("--role") === "orchestrator";
  const impl = value(vals, "--implementer");
  const author = impl ? models.resolveImplementer(catalog, impl) : undefined;
  if (impl && !author) deferNow("unknown implementing model");
  const high = value(vals, "--risk") === "high" ? 1 : 0;
  const tier = `T${orchestrator ? Number(vals.get("--coordination")) + 1 : Math.min(4, COMPLEXITY.indexOf(value(vals, "--complexity")) + 1 + high * (author ? 2 : 1))}`;
  const floors = models.tierFloors(assets);
  const floor = Number(floors.get(tier));
  const resolve = models.resolver(catalog);
  const clock = { ms: now.ms, offsetMinutes: now.off };
  const history = selectionHistory(ledger, single, capacity);
  const view = models.viewed(assets, history.capacity);
  const adjusted = cooled(view.assets, view.rows, resolve, clock);
  const context: Context = {
    assets: adjusted,
    floor,
    now: clock,
    resolve,
    author,
    emergency: models.emergencyEfforts(catalog),
    avoid: models.avoidMatch(adjusted, resolve),
    paced: floor >= Number(floors.get("T3")),
    handlesReset: true,
    ...(orchestrator ? { ladderCap: "high" } : {}),
  };
  return { context, history: history.all, poolId: view.poolId };
}

export function checkCalibration(
  input: Selection,
  context: Context,
  scan: Scan,
  history: readonly Row[],
  poolId: (provider: string) => string,
): void {
  if (context.author || history.length === 0) return;
  const cal = calibrated(
    scan.rows.map((row) => ({ ...row, pool: poolId(row.provider) })),
    {
      rows: history,
      assets: context.assets,
      catalog: input.catalog,
      resolve: context.resolve,
      now: input.now.ms,
      complexity: value(input.vals, "--complexity"),
      risk: value(input.vals, "--risk"),
    },
  );
  if (cal.applied || cal.lines.length > 0) deferNow("selection calibration needs Python");
}
