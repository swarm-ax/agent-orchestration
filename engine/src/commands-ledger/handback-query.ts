import { dirname, join, resolve } from "node:path";

import { logAssets, namedLedger } from "../commands/ledger/log-assets.ts";
import {
  explicitRepo,
  logCheckout,
  logCheckoutRepo,
  toplevel,
  type Where,
} from "../commands/ledger/log-repo.ts";
import { runKey } from "../commands/shared/run-id.ts";
import { preference } from "../core/assets.ts";
import { queryReceipt, type Query } from "../receipt.ts";
import { handbackReceiptLines } from "./handback-projection.ts";
import { plainRef } from "./history.ts";
import { climbs, requireEmptySandbox } from "./sandbox.ts";
import { deferNow, handled, refuse, type LedgerCommandResult, type LedgerEnv } from "./types.ts";

export { plainRef };

const MISSING = "submit a receipt with handback --ref ITEM --report FILE before querying it";
const RESTORE =
  "restore the matching receipt engine and original private report bytes, then rerun handback --query";

type Row = Record<string, unknown>;

function selectReceiptRow(
  rows: Iterable<string>,
  ref: string,
  run: string | undefined,
  repo: () => string | undefined,
): Row | undefined {
  let last: Row | undefined;
  let repository: string | null | undefined;
  for (const text of rows) {
    const parsed: unknown = JSON.parse(text);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) continue;
    const row = parsed as Row;
    if (row.event !== "handback-receipt" || row.ref !== ref) continue;
    if (run !== undefined && (runKey(run) === undefined || row.run_id !== run)) continue;
    if (repository === undefined) repository = repo() ?? null;
    if ((row.repo ?? null) === repository) last = row;
  }
  return last;
}

function latestReceipt(
  path: string,
  ref: string,
  run: string | undefined,
  repo: () => string | undefined,
  useIndex: boolean,
  vars: Readonly<Record<string, string | undefined>>,
): Row | undefined {
  return selectReceiptRow(handbackReceiptLines(path, ref, useIndex, vars), ref, run, repo);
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

type QueryScope = {
  run: string | undefined;
  repo: string;
  repoDir: string;
  ledger: string;
};

/** `_log_repo` as `handback` calls it: `--repo` as given, else the selected checkout's identity. */
function queryRepo(
  where: Where,
  given: QueryScope,
  aliases: ReadonlyMap<string, string>,
): string | undefined {
  if (given.repo !== "") return explicitRepo(given.repo, aliases);
  const root =
    given.repoDir === ""
      ? (toplevel(where) ?? where.cwd)
      : (logCheckout(given.repoDir, where) ?? deferNow("repo-dir changed during the query")).root
          .cwd;
  return logCheckoutRepo({ ...where, cwd: root }, aliases);
}

export function handbackQuery(
  env: LedgerEnv,
  ref: string,
  mode: Query["mode"],
  given: QueryScope,
): LedgerCommandResult {
  const vars = env.env;
  if (vars === undefined) {
    requireEmptySandbox(env);
    return refuse(MISSING);
  }
  if (climbs(env.assetsPath) || env.assetsPath.endsWith("/")) deferNow("assets path needs Python");
  const assets = logAssets(env.cwd, env.assetsPath, vars, true);
  // logAssets already guards overlays of ledger settings, including aliases and index options.
  const harnesses = assets.assets.get("harnesses");
  if (harnesses instanceof Map)
    for (const scope of harnesses.values()) {
      const preferences = scope instanceof Map ? scope.get("preferences") : undefined;
      if (preferences instanceof Map && preferences.has("handback"))
        deferNow("handback harness preferences need Python");
    }
  const useIndex =
    vars.AO_LEDGER_INDEX !== "0" && preference(assets.assets, "ledger.index") !== false;
  const named = namedLedger(given.ledger, env.cwd);
  // The empty-sandbox answer below looks beside the assets only.
  if (useIndex && !assets.present && named === undefined) {
    requireEmptySandbox(env);
    return refuse(MISSING);
  }
  const ledger = named ?? join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
  const where: Where = { cwd: env.cwd, env: vars };
  const row = latestReceipt(
    ledger,
    ref,
    given.run,
    () => queryRepo(where, given, assets.aliases),
    useIndex,
    vars,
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
