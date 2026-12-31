import { lstatSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

import { deferNow, type RetroEnv } from "../../commands-retro/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { resolveRewrites } from "../shared/blank-path.ts";
import { get, parseRows, readLedger } from "./ledger.ts";

export const PLAIN_REPO = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}\Z`);

export function resolveAssets(env: RetroEnv): string {
  if (env.assetsPath === "" || env.assetsPath.startsWith("~"))
    deferNow("assets path needs expansion");
  if (resolveRewrites(env.assetsPath)) deferNow("assets path needs Python");
  return resolve(env.cwd, env.assetsPath);
}

export function requireCleanArchives(dir: string, blocked: ReadonlySet<string>): string[] {
  if (lstatSync(dir, { throwIfNoEntry: false })?.isDirectory() !== true) return [];
  const archives: string[] = [];
  for (const name of readdirSync(dir).sort()) {
    if (
      name.startsWith("ledger.jsonl.rollup") ||
      name.startsWith("ledger.jsonl.usage.jsonl") ||
      name === "ledger.jsonl.order"
    )
      deferNow("ledger has rollup, usage, or order segment");
    if (!name.startsWith("ledger.jsonl.archive-")) continue;
    archives.push(name);
    const text = readLedger(join(dir, name));
    if (text === undefined) continue;
    for (const row of parseRows(text)) {
      const event = get(row, "event");
      if (typeof event === "string" && blocked.has(event))
        deferNow("archive contains relevant retro event");
    }
  }
  return archives;
}
