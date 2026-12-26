import * as fs from "node:fs";
import { dirname, join, resolve } from "node:path";

import { parseAvailableFileContent } from "../host/discovery.ts";
import type { SelectInputs } from "./select-journal.ts";
export { selectJournal, type SelectInputs } from "./select-journal.ts";
export { admitDiscovery } from "../host/discovery-guard.ts";
export { stageSelectDiscovery, commitSelectDiscovery } from "./select-capture.ts";
export type { CrossFamilyC6Context } from "../host/discovery-c6.ts";
import { pythonRegex } from "../parity/regex.ts";
import { deferNow, finish, handled, type RoutingEnv } from "./types.ts";

const nonAscii = pythonRegex(String.raw`[^\x20-\x7e]`);
const fileNonAscii = pythonRegex(String.raw`[^\t\r\n\x20-\x7e]`);
const spaced = pythonRegex(String.raw`\s`);
const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];
const MAX_AVAILABLE_BYTES = 1024 * 1024;
const { O_NONBLOCK, O_RDONLY } = fs.constants;
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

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
        if (fs.lstatSync(p, { throwIfNoEntry: false }) === undefined) continue;
      } catch {
        // Unreadable path defers below.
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

const regularBounded = (s: fs.Stats): boolean => s.isFile() && s.size <= MAX_AVAILABLE_BYTES;

function openRegularAvailable(filePath: string, env: RoutingEnv, command: string): number {
  const fullPath = resolve(env.cwd, filePath);
  try {
    const info = fs.statSync(fullPath);
    if (info.isDirectory()) failAvailableFile(filePath, env, command);
    if (!regularBounded(info)) deferNow("discovery file is special or oversized");
    return fs.openSync(fullPath, O_RDONLY | O_NONBLOCK);
  } catch (error) {
    const c = (error as NodeJS.ErrnoException).code;
    if (c === "ENOENT" || c === "EACCES" || c === "EISDIR" || c === "ENOTDIR")
      failAvailableFile(filePath, env, command);
    if (error instanceof Error && (error.message === "finished" || c === undefined)) throw error;
    deferNow("discovery file cannot be opened safely");
  }
}

function readAvailableFile(
  filePath: string,
  env: RoutingEnv,
  command: string,
  read?: (file: string) => Buffer | undefined,
): string {
  const badPath =
    filePath.endsWith("/") ||
    filePath.endsWith("/.") ||
    filePath === "." ||
    filePath.split("/").includes("..") ||
    env.cwd.split("/").includes("..");
  if (badPath) deferNow("discovery file path form");
  let fd: number | undefined;
  try {
    let bytes: Buffer | undefined;
    if (read === undefined) {
      fd = openRegularAvailable(filePath, env, command);
      if (!regularBounded(fs.fstatSync(fd))) deferNow("discovery file is special or oversized");
      bytes = fs.readFileSync(fd);
    } else {
      bytes = read(resolve(env.cwd, filePath));
      if (bytes === undefined) failAvailableFile(filePath, env, command);
    }
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf)
      deferNow("discovery file has UTF-8 BOM");
    let text: string;
    try {
      text = utf8.decode(bytes);
    } catch {
      failAvailableFile(filePath, env, command);
    }
    if (fileNonAscii.test(text)) deferNow("discovery file holds non-ASCII text");
    return text;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

/** Reject `@file` or non-ASCII text for fields that must be inline (e.g. `--implementer`). */
export function requireInlineText(raw: string): string {
  if (raw.startsWith("@") || nonAscii.test(raw)) deferNow("discovery file or non-ASCII text");
  return raw;
}

/** `--available` as the oracle normalises it: inline CSV or `@file` (capabilities JSON or pairs text). */
export function offeredPairs(
  raw: string,
  env?: RoutingEnv,
  command?: string,
  read?: (file: string) => Buffer | undefined,
  source?: SelectInputs,
): string[] {
  if (nonAscii.test(raw)) deferNow("non-ASCII text");
  if (!raw.startsWith("@"))
    return raw
      .split(",")
      .map((part) => part.trim())
      .filter((part) => part !== "");
  if (env === undefined || command === undefined) deferNow("discovery file needs routing env");
  const filePath = raw.slice(1).trimStart();
  if (filePath === "") failAvailableFile("@", env, command);
  const parsed = parseAvailableFileContent(
    filePath,
    readAvailableFile(filePath, env, command, read),
  );
  if (!parsed.ok) {
    if (parsed.defer === true) deferNow(parsed.reason);
    failAvailableFile(parsed.reason, env, command);
  }
  const e = env.env;
  if (
    parsed.capabilities &&
    (e.AGENT_ORCHESTRATION_HARNESS ?? "").trim() === "" &&
    (e.T3CODE_THREAD_ID ?? "").trim() === "" &&
    (e.CODEX_THREAD_ID ?? "").trim() !== ""
  )
    deferNow("capabilities JSON implies harness t3 over CODEX_THREAD_ID");
  return checkedDiscoveryPairs(parsed.pairs, source, parsed.capabilities ? "t3" : undefined);
}

// An explicit capabilities file implies T3. For an omitted offer list the bridge
// supplies the admitted cache as @file and prefixes non-T3 harnesses explicitly.
export function checkedDiscoveryPairs(
  pairs: string[],
  source: SelectInputs | undefined,
  harness: string | undefined,
): string[] {
  if (source !== undefined) source.discoveryHarness = harness;
  if (pairs.some((pair) => pair.includes(",") || nonAscii.test(pair)))
    deferNow("discovery pair contains control characters or comma");
  return pairs;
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

/** Item identity, checkout and run ID validation belong to the shared holds and receipt path. */
export function trackedForm(flags: ReadonlyMap<string, string | true>): boolean {
  return (
    flags.get("--role") === "implementer" && !flags.has("--implementer") && !flags.has("--rubric")
  );
}
