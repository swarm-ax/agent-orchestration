import { repoAliases } from "../commands/landing/identity.ts";
import { requirePlainProviders } from "../commands/ledger/history-host.ts";
import { logAssets, namedLedger, type LogAssets } from "../commands/ledger/log-assets.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { openCatalog } from "../host/catalog.ts";
import { calibrationSettings, outcomeRow, type Canonical, type Row } from "../outcomes/entry.ts";
import { catalogModels, norm, resolver } from "../reviewer-selection/entry.ts";
import { historyRows } from "./history-archives.ts";
import { compareStamp } from "./history-compare-evidence.ts";
import { deferNow, refuse, type LedgerEnv } from "./types.ts";

type Source = Pick<LogAssets, "assets" | "pool"> & {
  file: string;
  continuationHours: number;
  env: NonNullable<LedgerEnv["env"]>;
};
type Inputs = {
  pool: LogAssets["pool"];
  pacingMargin: number;
  ledger: string | undefined;
  settings: ReturnType<typeof calibrationSettings>;
  catalog: ReturnType<typeof openCatalog>;
  canonical: Canonical;
  aliases: ReturnType<typeof repoAliases>;
};

function printableName(name: unknown): boolean {
  return (
    typeof name === "string" &&
    name.trim() !== "" &&
    Array.from(name).every((char) => char >= " " && char <= "~")
  );
}

export function checkModels(value: unknown): void {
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
  const { assets, text, pool } = logAssets(cwd, file, env, true, true);
  const continuationHours = preference(assets, "history.continuation_hours") ?? 24;
  if (
    typeof continuationHours !== "number" ||
    !Number.isSafeInteger(continuationHours) ||
    continuationHours < 1 ||
    (continuationHours !== 24 &&
      (text.split("continuation_hours").length !== 2 ||
        !text
          .split("\n")
          .some((line) => line.trim() === `continuation_hours: ${continuationHours}`)))
  )
    deferNow("calibration preferences need Python");
  checkModels(preference(assets, "models"));
  requirePlainProviders(assets, text, true);
  // Python's positive duration validator bounds integers before timedelta conversion.
  return {
    file,
    assets,
    env,
    continuationHours: continuationHours > 2 ** 31 - 1 ? 24 : continuationHours,
    pool,
  };
}

/** A YAML integer can round to Infinity here while Python still treats it as an integer. */
function refuseOverflow(assets: YamlMap): void {
  const decay = "selection.calibration_half_life_days";
  const halfLife = preference(assets, decay);
  const keys = [
    "selection.calibration_prior_weight",
    halfLife === undefined || halfLife === null ? "select.measured_cost.window_days" : decay,
    "selection.calibration_scale_per_pct",
  ];
  for (const key of keys)
    if (preference(assets, key) === Infinity)
      refuse(
        `set ${key} to a finite positive number in assets.yaml and rerun`,
        `error: ${key} exceeds the supported numeric range`,
      );
}

export function calibrationInputs(
  input: LedgerEnv,
  source: Source,
  catalogPath: string,
  ledgerPath: string,
): Inputs {
  const { assets, file, env } = source;
  refuseOverflow(assets);
  const settings = calibrationSettings(assets);
  if (settings.exclude.some((name) => !printableName(name)))
    deferNow("calibration numeric settings need Python");
  const ledger = namedLedger(ledgerPath, input.cwd);
  const catalog = openCatalog(
    { cwd: input.cwd, assetsPath: file, env },
    namedLedger(catalogPath, input.cwd),
  );
  for (const model of catalogModels(catalog)) {
    const id = model.get("id");
    if (typeof id === "string" && id !== norm(id)) deferNow("catalog model spelling needs Python");
  }
  const lookup = resolver(catalog);
  const canonical: Canonical = (raw) => {
    if (raw === null) return null;
    const id = lookup(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : norm(raw) || null;
  };
  const margin = preference(assets, "select.tie_margin");
  const pacingMargin =
    typeof margin === "number" && Number.isFinite(margin) && margin >= 0 ? margin : 0.5;
  const providers = assets.get("providers");
  const pool = (provider: string): string => {
    const id = source.pool(provider);
    if (
      assets.has("harnesses") &&
      Array.isArray(providers) &&
      providers.length > 0 &&
      !providers.some((row) => row instanceof Map && row.get("id") === id)
    )
      deferNow("unmapped replay provider needs Python");
    return id;
  };
  return { ledger, settings, catalog, canonical, aliases: repoAliases(assets), pool, pacingMargin };
}

export function calibrationRows(
  path: string,
  env: Source["env"],
  wallClock?: number,
): { rows: Row[]; persist: () => void } {
  const rows: Row[] = [];
  const persist = historyRows(path, env, (row) => {
    if (outcomeRow(row) === undefined) return false;
    const stamp = compareStamp(row.ts);
    if (stamp === undefined) return false;
    if (wallClock !== undefined) {
      for (const time of [stamp, compareStamp(row.binding_ts)]) {
        if (time !== undefined && time > wallClock && time < wallClock + 1000)
          deferNow("ledger evidence is within the wall clock's current millisecond");
      }
    }
    if (Object.hasOwn(row.finding_classes ?? {}, "\0float")) deferNow("non-mapping findings");
    rows.push(row);
    return true;
  });
  return { rows, persist };
}
