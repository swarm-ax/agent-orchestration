// Catalog windows for `history --context`, and the next command it names when rows cannot be
// bucketed or linked.
import { dirname, resolve } from "node:path";

import { openCatalog } from "../host/catalog.ts";
import { readRegularFile, statSync } from "../regular-file.ts";
import { resolver, type CatalogModel, type Resolve } from "../reviewer-selection/entry.ts";
import { skillFile } from "../skill-dir.ts";
import { shellQuote } from "../supervision/text.ts";
import { text, type Flags } from "./argv.ts";
import type { UsageRow } from "./history-context-evidence.ts";
import { compareCodePoints, ODD_WINDOW } from "./history-shared.ts";
import { deferNow, type LedgerEnv } from "./types.ts";

const MAX_LOCAL = 1024 * 1024;
const strictUtf8 = new TextDecoder("utf-8", { fatal: true });

const RECAPTURE_DEFAULTS: Record<string, string> = {
  claude: "--from claude",
  codex: '--from codex --sessions "${CODEX_HOME:-$HOME/.codex}/sessions"',
  t3: '--from t3 --input "${AO_USAGE_T3_INPUT:?set AO_USAGE_T3_INPUT to your T3 export}"',
};

const localCatalog = (env: LedgerEnv): string =>
  resolve(dirname(resolve(env.cwd, env.assetsPath)), "catalog.local.yaml");

export const catalogNote = (model: string, env: LedgerEnv): string =>
  `note: add context_window for ${model} in ${shellQuote(localCatalog(env))}`;

export function modelLookup(env: LedgerEnv): (model: string) => CatalogModel | undefined {
  let resolveModel: Resolve | undefined;
  const local = localCatalog(env);
  return (model) => {
    if (resolveModel === undefined) {
      const info = statSync(local, { throwIfNoEntry: false });
      if (info !== undefined && (!info.isFile() || info.size > MAX_LOCAL))
        deferNow("local catalog is not a plain file");
      if (info !== undefined && ODD_WINDOW.test(strictUtf8.decode(readRegularFile(local))))
        deferNow("this context_window form needs Python");
      resolveModel = resolver(
        openCatalog({ cwd: env.cwd, assetsPath: env.assetsPath, env: env.env ?? {} }),
      );
    }
    return resolveModel(model, true, true)[0];
  };
}

const orch = (...args: string[]): string =>
  ["python3", skillFile("scripts/orch.py"), ...args].map(shellQuote).join(" ");

/** The unlinked rows' next step: capture them again into a fresh ledger. */
export function recapture(rows: readonly UsageRow[]): string[] {
  const sources = [
    ...new Set(rows.flatMap((r) => (typeof r.source === "string" ? [r.source] : []))),
  ];
  const source = sources.length === 1 ? (sources[0] ?? "") : "";
  const defaults = Object.hasOwn(RECAPTURE_DEFAULTS, source)
    ? RECAPTURE_DEFAULTS[source]
    : undefined;
  return [
    "note: set -- to reuse the original capture flags, including --map-from when needed",
    ...(defaults === undefined ? [] : [`run: if [ "$#" -eq 0 ]; then set -- ${defaults}; fi`]),
    `run: usage_ledger=$(mktemp) && ${orch("usage")} "$@" --ledger "$usage_ledger"`,
    'action: recapture in a fresh ledger with the command above, then report on "$usage_ledger"',
  ];
}

/** The most common model without a window, the first name winning a tie. */
export function topUnknown(unknown: readonly (string | undefined)[]): string | undefined {
  const counts = new Map<string, number>();
  for (const model of unknown)
    if (model !== undefined) counts.set(model, (counts.get(model) ?? 0) + 1);
  return [...counts].sort(([a, n], [b, m]) => m - n || compareCodePoints(a, b))[0]?.[0];
}

export function reportCommand(flags: Flags): string {
  const last = flags.has("--last") ? Number(text(flags, "--last")) : undefined;
  const ref = text(flags, "--ref");
  return orch(
    "history",
    "--role",
    "orchestrator",
    "--context",
    ...(flags.has("--hide-amounts") ? ["--hide-amounts"] : []),
    ...(flags.has("--quality-events") ? ["--quality-events"] : []),
    ...(flags.has("--no-quality-events") ? ["--no-quality-events"] : []),
    ...(last === undefined ? [] : ["--last", String(last)]),
    ...(flags.has("--ref") ? ["--ref", ref] : []),
  );
}
