import { lstatSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { deferNow, type RoutingEnv } from "./types.ts";

const nonAscii = pythonRegex(String.raw`[^\x20-\x7e]`);
const spaced = pythonRegex(String.raw`\s`);

const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

/**
 * The oracle reads assets.yaml, the plans directory and the ledger next to it before it validates
 * anything. Only a sandbox where none of them exists has one fixed outcome, so any of them defers.
 * Only a clean ENOENT proves absence: a dangling link, a file where a directory should be
 * (ENOTDIR) or an unreadable path all defer.
 */
export function requireEmptySandbox(env: RoutingEnv): void {
  const assets = resolve(env.cwd, env.assetsPath);
  const home = dirname(assets);
  for (const path of [assets, join(home, "plans"), join(home, "ledger.jsonl")]) {
    try {
      lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    }
    deferNow("assets, plans or ledger present or unreadable");
  }
}

/** `--available` as the oracle normalises it: trimmed, non-empty entries. `@file` and non-ASCII defer. */
export function offeredPairs(raw: string): string[] {
  if (raw.startsWith("@") || nonAscii.test(raw)) deferNow("discovery file or non-ASCII text");
  return raw
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part !== "");
}

/**
 * Pairs `bad_available_entries` rejects. A model name with inner whitespace may be a catalog
 * display name, so it defers instead of guessing.
 */
export function badPairs(pairs: readonly string[]): string[] {
  const bad: string[] = [];
  for (const pair of pairs) {
    const cut = pair.indexOf(":");
    const provider = cut < 0 ? "" : pair.slice(0, cut);
    const model = cut < 0 ? "" : pair.slice(cut + 1).trim();
    if (cut < 0 || provider === "" || spaced.test(provider) || model === "" || pair.includes(";"))
      bad.push(pair);
    else if (spaced.test(model)) deferNow("model display name needs the catalog");
  }
  return bad;
}

export type Rung = { provider: string; model: string };

/** `_parse_pme(value, allow_slash=True)`: the provider and model of a `provider:model@effort`. */
export function parseRung(value: string): Rung | undefined {
  if (nonAscii.test(value)) deferNow("non-ASCII rung");
  const text = value.trim();
  const at = text.lastIndexOf("@");
  if (text === "" || value.includes(";") || at < 0) return undefined;
  const pair = text.slice(0, at).trim();
  const effort = text
    .slice(at + 1)
    .trim()
    .toLowerCase();
  const sep = pair.includes(":") ? ":" : pair.includes("/") ? "/" : "";
  if (sep === "") return undefined;
  const cut = pair.indexOf(sep);
  const provider = pair.slice(0, cut).trim();
  const model = pair.slice(cut + 1).trim();
  const valid =
    provider !== "" && model !== "" && !spaced.test(provider) && EFFORTS.includes(effort);
  return valid ? { provider, model } : undefined;
}

/** The rejected entries as the oracle lists them: capped at 10, then a `… N more` marker. */
export function badPairsNote(bad: readonly string[]): string {
  const shown =
    bad.length > 10 ? [...bad.slice(0, 10), `… ${bad.length - 10} more (rerun with --full)`] : bad;
  return shown.join(", ");
}
