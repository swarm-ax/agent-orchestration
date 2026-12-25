import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";

import { parseAvailableFileContent } from "../host/discovery.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, finish, handled, type RoutingEnv } from "./types.ts";

const nonAscii = pythonRegex(String.raw`[^\x20-\x7e]`);
const fileNonAscii = pythonRegex(String.raw`[^\t\r\n\x20-\x7e]`);
const spaced = pythonRegex(String.raw`\s`);
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const MAX_AVAILABLE_BYTES = 1024 * 1024;
const { O_NONBLOCK, O_RDONLY } = fs.constants;
const utf8 = new TextDecoder("utf-8", { fatal: true });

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
      fs.lstatSync(path);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") continue;
    }
    deferNow("assets, plans or ledger present or unreadable");
  }
}

function failAvailableFile(bad: string, env: RoutingEnv, command: string): never {
  if (command === "select" || command === "defer") {
    const home = dirname(resolve(env.cwd, env.assetsPath));
    for (const p of [join(home, "plans"), join(home, "ledger.jsonl")]) {
      try {
        fs.lstatSync(p);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code === "ENOENT") continue;
      }
      deferNow("pause state may precede --available @file error");
    }
  }
  const sfx = bad.endsWith(")") ? "" : " is not readable";
  finish(
    handled(1, [
      `error: --available file ${bad}${sfx}`,
      `error: 1 problem(s); action: fix --available (comma-separated <provider>:<model-id> pairs, or @<readable file>) and rerun ${command}`,
    ]),
  );
}

function readAvailableFile(filePath: string, env: RoutingEnv, command: string): string {
  let fd: number;
  try {
    fd = fs.openSync(resolve(env.cwd, filePath), O_RDONLY | O_NONBLOCK);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "EACCES" || code === "EISDIR" || code === "ENOTDIR")
      failAvailableFile(filePath, env, command);
    deferNow("discovery file cannot be opened safely");
  }
  try {
    const info = fs.fstatSync(fd);
    if (!info.isFile() || info.size > MAX_AVAILABLE_BYTES)
      deferNow("discovery file is special or oversized");
    let text: string;
    try {
      text = utf8.decode(fs.readFileSync(fd));
    } catch {
      failAvailableFile(filePath, env, command);
    }
    if (fileNonAscii.test(text)) deferNow("discovery file holds non-ASCII text");
    return text;
  } finally {
    fs.closeSync(fd);
  }
}

/** Reject `@file` or non-ASCII text for fields that must be inline (e.g. `--implementer`). */
export function requireInlineText(raw: string): string {
  if (raw.startsWith("@") || nonAscii.test(raw)) deferNow("discovery file or non-ASCII text");
  return raw;
}

/** `--available` as the oracle normalises it: inline CSV or `@file` (capabilities JSON or pairs text). */
export function offeredPairs(raw: string, env?: RoutingEnv, command?: string): string[] {
  if (nonAscii.test(raw)) deferNow("non-ASCII text");
  if (raw.startsWith("@")) {
    if (env === undefined || command === undefined) deferNow("discovery file needs routing env");
    const filePath = raw.slice(1).trimStart();
    if (filePath === "") failAvailableFile("@", env, command);
    const parsed = parseAvailableFileContent(filePath, readAvailableFile(filePath, env, command));
    if (!parsed.ok) failAvailableFile(parsed.reason, env, command);
    return parsed.pairs;
  }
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
