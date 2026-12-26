import { requirePlainProviders } from "../commands/ledger/history-host.ts";
import { logAssets, namedLedger } from "../commands/ledger/log-assets.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { parseJson } from "../commands/selection/io.ts";
import { preference } from "../core/entry.ts";
import { openCatalog } from "../host/catalog.ts";
import { retention } from "../host/ledger.ts";
import { calibrationSettings, outcomeRow } from "../outcomes/entry.ts";
import type { Canonical, Row } from "../outcomes/entry.ts";
import { norm, resolver } from "../reviewer-selection/entry.ts";
import { compareStamp } from "./history-compare-evidence.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

export function calibrationAssets({ cwd, assetsPath, env }: LedgerEnv) {
  if (env === undefined) return deferNow("calibration environment needs Python");
  const file = namedLedger(assetsPath, cwd) ?? deferNow("assets path needs Python");
  const { assets, text } = logAssets(cwd, file, env);
  if (assets.has("harnesses") || preference(assets, "history.continuation_hours") !== undefined)
    deferNow("calibration preferences need Python");
  requirePlainProviders(assets, text, false);
  return { file, assets, env };
}

export function calibrationInputs(input: LedgerEnv, source: ReturnType<typeof calibrationAssets>) {
  const { assets, file, env } = source;
  const settings = calibrationSettings(assets);
  if (
    settings.prior < 1 ||
    settings.halfLife < 1 ||
    settings.scale > 1 ||
    settings.exclude.length > 0 ||
    preference(assets, "select.tie_margin") !== undefined
  )
    deferNow("calibration numeric settings need Python");
  const catalog = openCatalog({ cwd: input.cwd, assetsPath: file, env });
  const lookup = resolver(catalog);
  const canonical: Canonical = (raw) => {
    if (raw === null) return null;
    const id = lookup(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : norm(raw) || null;
  };
  return { settings, catalog, canonical };
}

export function calibrationRows(path: string): Row[] {
  const rows: Row[] = [];
  const retain = retention();
  for (const line of ledgerLines(path, { stable: true })) {
    const parsed = parseJson(line.text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Row;
    if (outcomeRow(row) === undefined || compareStamp(row.ts) === undefined) continue;
    if (Object.hasOwn(row.finding_classes ?? {}, "\0float")) deferNow("non-mapping findings");
    retain(line.text.length);
    rows.push(row);
  }
  return rows;
}
