import { dirname, join } from "node:path";

import { repoAliases } from "../commands/landing/identity.ts";
import { aliased, requirePlainProviders } from "../commands/ledger/history-host.ts";
import { logAssets, namedLedger } from "../commands/ledger/log-assets.ts";
import { preference } from "../core/entry.ts";
import { openCatalog } from "../host/catalog.ts";
import { pythonOutputIsUtf8 } from "../host/text.ts";
import type { Canonical } from "../outcomes/entry.ts";
import { norm, resolver } from "../reviewer-selection/entry.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

type Inputs = {
  path: string;
  canonical: Canonical;
  aliases: ReturnType<typeof repoAliases>;
  continuationHours: number;
};

export function compareInputs({ cwd, assetsPath, env }: LedgerEnv): Inputs {
  if (env === undefined || !pythonOutputIsUtf8(env)) deferNow("Python output is not UTF-8");
  const assetsFile = namedLedger(assetsPath, cwd) ?? deferNow("assets path needs Python");
  const path = join(dirname(assetsFile), "ledger.jsonl");
  const { assets, text: source } = logAssets(cwd, assetsFile, env, true, true);
  const rawHours = preference(assets, "history.continuation_hours");
  const continuationHours =
    typeof rawHours === "number" && Number.isSafeInteger(rawHours) && rawHours >= 1
      ? rawHours > 2 ** 31 - 1
        ? 24
        : rawHours
      : 24;
  requirePlainProviders(assets, source, aliased(assets));
  const lookup = resolver(openCatalog({ cwd, assetsPath: assetsFile, env }));
  const canonical: Canonical = (raw) => {
    if (raw === null) return null;
    const id = lookup(raw, true, true)[0]?.get("id");
    return typeof id === "string" ? id : norm(raw) || null;
  };
  return { path, canonical, aliases: repoAliases(assets), continuationHours };
}
