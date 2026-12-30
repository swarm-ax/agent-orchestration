import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferralReason, deferNow } from "../shared/result.ts";

const DEFAULT_TERMS_REL = ".config/agent-orchestration/private-terms.txt";
const UNIVERSAL_NEWLINE = pythonRegex("\r\n|[\n\r]");
const NON_ASCII = pythonRegex(String.raw`[^\x00-\x7f]`);

const PRIVATE_TERMS_READ_ERROR =
  "restore read access to the private-terms list (AO_PRIVATE_TERMS), " +
  "then retry the same retro-check command";

type Env = Readonly<Record<string, string | undefined>>;

function expandUser(raw: string, env: Env): string {
  if (raw !== "~" && !raw.startsWith("~/")) {
    if (raw.startsWith("~")) deferNow("private-terms path needs Python expanduser");
    return raw;
  }
  const home = env.HOME !== undefined && env.HOME !== "" ? env.HOME : homedir();
  return raw === "~" ? home : join(home, raw.slice(2));
}

function casefoldAscii(text: string): string {
  if (NON_ASCII.test(text)) deferNow("private-terms matching needs Python casefold");
  return text.toLowerCase();
}

export function resolveTermsPath(termsFile?: string, env: Env = process.env): string {
  if (termsFile !== undefined) return termsFile;
  const configured = env.AO_PRIVATE_TERMS;
  if (configured !== undefined && configured !== "") return expandUser(configured, env);
  return expandUser(`~/${DEFAULT_TERMS_REL}`, env);
}

/**
 * Port of `orch_private_terms.load_terms`.
 * Returns `undefined` when no list exists (ENOENT / Python `FileNotFoundError`).
 * Throws on unreadable files or invalid UTF-8 (matching Python `OSError` / `UnicodeError`).
 * Defers cleanly on non-ASCII terms (where JS `toLowerCase` can differ from Python `str.casefold`)
 * or `~user` paths.
 */
export function loadTerms(termsFile?: string, env: Env = process.env): Set<string> | undefined {
  const path = resolveTermsPath(termsFile, env);
  let bytes: Buffer;
  try {
    bytes = readFileSync(path);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
  const decoded = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  const terms = new Set<string>();
  for (const rawLine of decoded.split(UNIVERSAL_NEWLINE)) {
    const line = strip(rawLine);
    if (line === "" || line.startsWith("#")) continue;
    terms.add(casefoldAscii(line));
  }
  return terms;
}

/**
 * Port of `orch_private_terms.contains_term`.
 * Defers cleanly on non-ASCII text where JS `toLowerCase` can differ from Python `str.casefold`.
 */
export function containsTerm(text: string, terms: ReadonlySet<string>): boolean {
  if (terms.size === 0) return false;
  const folded = casefoldAscii(text);
  for (const term of terms) {
    if (folded.includes(term)) return true;
  }
  return false;
}

/**
 * Port of `orch_retro_upstream._check_private_terms`.
 * Returns `undefined` when clean or when no list exists, or the exact `ValueError` message
 * Python passes to `_action(...)` on read error, decode error, or term match.
 */
export function checkPrivateTerms(
  title: string,
  body: string,
  env: Env = process.env,
): string | undefined {
  let terms: Set<string> | undefined;
  try {
    terms = loadTerms(undefined, env);
  } catch (err) {
    if (deferralReason(err) !== undefined) throw err;
    return PRIVATE_TERMS_READ_ERROR;
  }
  if (terms === undefined) return undefined;
  for (const [field, value] of [
    ["title", title],
    ["body", body],
  ] as const) {
    if (containsTerm(value, terms)) {
      return `remove the private term from the upstream issue ${field} in --issue-body, then retry the same retro-check command`;
    }
  }
  return undefined;
}
