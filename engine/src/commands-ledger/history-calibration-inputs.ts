import { requirePlainProviders } from "../commands/ledger/history-host.ts";
import { logAssets, namedLedger, type LogAssets } from "../commands/ledger/log-assets.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { preference } from "../core/entry.ts";
import { openCatalog } from "../host/catalog.ts";
import { parseEntryLine, retention } from "../host/ledger.ts";
import { calibrationSettings, outcomeRow, type Canonical, type Row } from "../outcomes/entry.ts";
import { catalogModels, norm, resolver } from "../reviewer-selection/entry.ts";
import { compareStamp } from "./history-compare-evidence.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

type Source = Pick<LogAssets, "assets"> & { file: string; env: NonNullable<LedgerEnv["env"]> };
type Inputs = {
  settings: ReturnType<typeof calibrationSettings>;
  catalog: ReturnType<typeof openCatalog>;
  canonical: Canonical;
};

function printableName(name: unknown): boolean {
  return (
    typeof name === "string" &&
    name.trim() !== "" &&
    Array.from(name).every((char) => char >= " " && char <= "~")
  );
}

function checkModels(value: unknown): void {
  if (value === undefined) return;
  if (value instanceof Map && value.size === Number(value.has("avoid"))) {
    const avoid: unknown = value.has("avoid") ? value.get("avoid") : [];
    if (Array.isArray(avoid) && avoid.every(printableName)) return;
  }
  deferNow("model preferences need Python");
}

export function calibrationAssets({ cwd, assetsPath, env }: LedgerEnv): Source {
  if (env === undefined) return deferNow("calibration environment needs Python");
  const file = namedLedger(assetsPath, cwd) ?? deferNow("assets path needs Python");
  const { assets, text } = logAssets(cwd, file, env);
  if (assets.has("harnesses") || preference(assets, "history.continuation_hours") !== undefined)
    deferNow("calibration preferences need Python");
  checkModels(preference(assets, "models"));
  requirePlainProviders(assets, text, false);
  return { file, assets, env };
}

export function calibrationInputs(input: LedgerEnv, source: Source): Inputs {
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
  if (catalogModels(catalog).some((model) => model.has("prior_epoch")))
    deferNow("catalog epochs need Python");
  const lookup = resolver(catalog);
  const canonical: Canonical = (raw) => {
    if (raw === null) return null;
    const id = lookup(raw, true, true)[0]?.get("id");
    if (typeof id === "string" && id !== norm(id)) deferNow("catalog model spelling needs Python");
    return typeof id === "string" ? id : norm(raw) || null;
  };
  return { settings, catalog, canonical };
}

export function calibrationRows(path: string, wallClock?: number): Row[] {
  const rows: Row[] = [];
  const retain = retention();
  for (const line of ledgerLines(path, { stable: true })) {
    const row = parseEntryLine(line.text, "skipMalformed");
    if (row === undefined) continue;
    if (outcomeRow(row) === undefined) continue;
    const stamp = compareStamp(row.ts);
    if (stamp === undefined) continue;
    if (wallClock !== undefined) {
      for (const time of [stamp, compareStamp(row.binding_ts)]) {
        if (time !== undefined && time > wallClock && time < wallClock + 1000)
          deferNow("ledger evidence is within the wall clock's current millisecond");
      }
    }
    if (Object.hasOwn(row.finding_classes ?? {}, "\0float")) deferNow("non-mapping findings");
    retain(line.text.length);
    rows.push(row);
  }
  return rows;
}
