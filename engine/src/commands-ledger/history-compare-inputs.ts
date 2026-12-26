import { dirname, join } from "node:path";

import { requirePlainProviders } from "../commands/ledger/history-host.ts";
import { logAssets, namedLedger } from "../commands/ledger/log-assets.ts";
import { preference } from "../core/entry.ts";
import { openCatalog } from "../host/catalog.ts";
import type { Canonical } from "../outcomes/entry.ts";
import { norm, resolver } from "../reviewer-selection/entry.ts";
import { text, type Flags } from "./argv.ts";
import { compareStamp } from "./history-compare-evidence.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

type Inputs = {
  path: string;
  canonical: Canonical;
  window: [now: number | undefined, since: number | undefined];
};

export function compareInputs(flags: Flags, { cwd, assetsPath, env }: LedgerEnv): Inputs {
  if (env?.AO_LEDGER_CACHE !== "0") deferNow("compare cache needs Python");
  if (!flags.has("--now")) deferNow("comparison wall clock needs Python");
  const now = compareStamp(text(flags, "--now"), true);
  const since = flags.has("--since") ? compareStamp(text(flags, "--since"), true) : -Infinity;
  const assetsFile = namedLedger(assetsPath, cwd) ?? deferNow("assets path needs Python");
  const { assets, text: source } = logAssets(cwd, assetsFile, env);
  if (assets.has("harnesses") || preference(assets, "history.continuation_hours") !== undefined)
    deferNow("comparison preferences need Python");
  requirePlainProviders(assets, source, false);
  const lookup = resolver(openCatalog({ cwd, assetsPath: assetsFile, env }));
  const canonical: Canonical = (raw) => {
    if (raw === null) return null;
    const id = lookup(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : norm(raw) || null;
  };
  return { path: join(dirname(assetsFile), "ledger.jsonl"), canonical, window: [now, since] };
}
