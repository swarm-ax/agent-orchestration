import { dirname, join, resolve } from "node:path";

import { logAssets } from "../commands/ledger/log-assets.ts";
import { logCheckoutRepo, toplevel, type Where } from "../commands/ledger/log-repo.ts";
import { ledgerLines } from "../commands/ledger/reader.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { preference } from "../core/assets.ts";
import { queryReceipt, type Query } from "../receipt.ts";
import { plainRef } from "./history.ts";
import { climbs, requireEmptySandbox } from "./sandbox.ts";
import { deferNow, handled, refuse, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

export { plainRef };

const MISSING = "submit a receipt with handback --ref ITEM --report FILE before querying it";
const RESTORE =
  "restore the matching receipt engine and original private report bytes, then rerun handback --query";

type Row = Record<string, unknown>;

function latestReceipt(
  path: string,
  ref: string,
  run: string | undefined,
  repo: () => string | undefined,
): Row | undefined {
  let last: Row | undefined;
  let repository: string | null | undefined;
  for (const line of ledgerLines(path, {
    events: ["handback-receipt"],
    refs: [ref],
    stable: true,
  })) {
    const parsed: unknown = JSON.parse(line.text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Row;
    if (row.event !== "handback-receipt" || row.ref !== ref) continue;
    if (run !== undefined && (runKey(run) === undefined || row.run_id !== run)) continue;
    if (repository === undefined) repository = repo() ?? null;
    if ((row.repo ?? null) === repository) last = row;
  }
  return last;
}

function pointer(value: unknown): Query["pointer"] | undefined {
  const item = value as Partial<Query["pointer"]> | null | undefined;
  if (
    typeof item?.path !== "string" ||
    typeof item.sha256 !== "string" ||
    typeof item.mode !== "string"
  )
    return undefined;
  if (Object.keys(value as Row).join(",") !== "path,mode,sha256")
    deferNow("receipt pointer key order needs Python");
  return { path: item.path, mode: item.mode, sha256: item.sha256 };
}

function summary(
  input: Omit<Query, "pointer" | "sidecar" | "check" | "observed">,
  row: Row,
): LedgerCommandResult {
  const report = pointer(row.pointer);
  const sidecar = pointer(row.sidecar);
  if (
    report === undefined ||
    (row.sidecar !== undefined && row.sidecar !== null && sidecar === undefined) ||
    typeof row.check !== "string"
  )
    return refuse(RESTORE);
  const observed = row.observed;
  if (observed !== undefined && observed !== null && typeof observed !== "string")
    deferNow("handback observation needs Python");
  try {
    const result = queryReceipt({
      mode: input.mode,
      pointer: report,
      directory: input.directory,
      ...(sidecar === undefined ? {} : { sidecar }),
      check: row.check,
      ...(typeof observed === "string" ? { observed } : {}),
      budget: input.budget,
    });
    if ("summary" in result) return handled(0, [result.summary]);
  } catch {
    // The receipt engine reports archive and parse failures without printing the receipt.
  }
  return refuse(RESTORE);
}

const PROJECTION_ENGINES = new Set<unknown>(["ts", "auto", "hybrid"]);

function mayUpdateProjection(
  vars: Readonly<Record<string, string | undefined>>,
  assets: ReturnType<typeof logAssets>["assets"],
): boolean {
  if (vars.AO_LEDGER_INDEX === "0" || preference(assets, "ledger.index") === false) return false;
  if (vars.AO_LEDGER_INDEX === "1") return true;
  const envEngine =
    vars.AO_ENGINE !== undefined && vars.AO_ENGINE !== "" ? vars.AO_ENGINE : undefined;
  return PROJECTION_ENGINES.has(envEngine ?? preference(assets, "runtime.engine"));
}

export function handbackQuery(
  env: LedgerEnv,
  ref: string,
  mode: Query["mode"],
  run: string | undefined,
): LedgerCommandResult {
  const vars = env.env;
  if (vars === undefined) {
    requireEmptySandbox(env);
    return refuse(MISSING);
  }
  if (climbs(env.assetsPath) || env.assetsPath.endsWith("/")) deferNow("assets path needs Python");
  if (!["", "0", "1"].includes(vars.AO_LEDGER_INDEX ?? "")) deferNow("AO_LEDGER_INDEX is invalid");
  const assets = logAssets(env.cwd, env.assetsPath, vars, true);
  // logAssets already guards overlays of ledger settings, including aliases and index options.
  const harnesses = assets.assets.get("harnesses");
  if (harnesses instanceof Map)
    for (const scope of harnesses.values()) {
      const preferences = scope instanceof Map ? scope.get("preferences") : undefined;
      if (preferences instanceof Map && preferences.has("handback"))
        deferNow("handback harness preferences need Python");
    }
  if (mayUpdateProjection(vars, assets.assets)) {
    if (!assets.present) {
      requireEmptySandbox(env);
      return refuse(MISSING);
    }
    deferNow("handback query may update the ledger projection");
  }
  const ledger = join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
  const where: Where = { cwd: env.cwd, env: vars };
  const row = latestReceipt(ledger, ref, run, () =>
    logCheckoutRepo({ ...where, cwd: toplevel(where) ?? where.cwd }, assets.repoKey),
  );
  if (row === undefined) return refuse(MISSING);
  return summary(
    {
      mode,
      directory: ledger + ".receipts",
      budget: preference(assets.assets, "handback.summary_bytes"),
    },
    row,
  );
}
