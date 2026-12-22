import { closeSync, constants, fstatSync, openSync, readdirSync, readFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { ROTATE_BYTES } from "./store.ts";

/** A ledger row as a `Map`: keys come from the file, so they are never read as object properties. */
export type Row = ReadonlyMap<string, unknown>;
/** A ledger row with the line it came from, so a number is judged by its spelling. */
export type Seen = { row: Row; line: string };
export type Attempt = { select?: Seen; complete?: Seen };

/** A `--ref` that `_clean_ref` keeps as typed and that names no forge item (no `#`, `:`, `/`, bare number or `pr-N`). */
const REF = pythonRegex(String.raw`^(?:[A-Za-z0-9][A-Za-z0-9._-]{0,61}[A-Za-z0-9._]|[A-Za-z])\Z`);
const ITEM = pythonRegex(String.raw`^(?:pr[-_]+)?[0-9]+\Z`, "i");
/** A `--note` that `_clean_note` returns untouched: plain words, one space apart, at most 160 characters. */
const NOTE = pythonRegex(String.raw`^[A-Za-z0-9.,;:!?()'"_= -]{1,160}\Z`);
const SPACING = pythonRegex(String.raw`^ | $|  `);
const KEYWORD = pythonRegex(
  String.raw`pass|pwd|secret|token|api[_-]?key|credential|auth|cookie|session|prompt|system|user|assistant`,
  "i",
);
const TOKEN = pythonRegex(
  String.raw`\b(?:gh[pousr]_|github_pat_|sk-|xox[abpr]-|AKIA)|[A-Za-z0-9_=-]{40}`,
  "i",
);
const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];

export const safeRef = (ref: string): boolean => REF.test(ref) && !ITEM.test(ref);

/** Anything `_clean_note` could redact (prompt text, secret values, paths, token-like runs) is not safe. */
export const safeNote = (note: string): boolean =>
  NOTE.test(note) &&
  !SPACING.test(note) &&
  !TOKEN.test(note) &&
  !((note.includes(":") || note.includes("=")) && KEYWORD.test(note));

type Identity = { version: 1; kind: "local"; namespace: string; local_id: string };

/** `_local_identity`: what the oracle stamps on a row whose ref names no forge item. */
export const localIdentity = (repo: string, ref: string): Identity => ({
  version: 1,
  kind: "local",
  namespace: repo,
  local_id: ref,
});

function ledgerText(real: string): string {
  const name = basename(real);
  if (
    readdirSync(dirname(real)).some(
      (entry) => entry.startsWith(`${name}.archive-`) || entry.startsWith(`${name}.rollup`),
    )
  )
    deferNow("rotated ledger segments");
  let fd: number;
  try {
    fd = openSync(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "ENOENT" ? "" : deferNow("ledger unreadable");
  }
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || info.size >= ROTATE_BYTES) deferNow("ledger is not a plain file");
    const bytes = readFileSync(fd);
    if (bytes.length >= ROTATE_BYTES) deferNow("ledger needs rotation");
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } catch {
    return deferNow("ledger needs Python to read");
  } finally {
    closeSync(fd);
  }
}

/**
 * `_ledger_attempt`: the latest select of `ref` by `role` and the complete logged after it. A
 * ledger Python would read differently (carriage returns, bad UTF-8, a row that is not JSON,
 * rotated segments) defers; rows that are valid JSON but not objects are skipped as Python does.
 */
export function priorAttempt(real: string, repo: string, ref: string, role: string): Attempt {
  const text = ledgerText(real);
  if (text.includes("\r")) deferNow("ledger has carriage returns");
  const current: Attempt = {};
  for (const line of text.split("\n")) {
    if (line.trim() === "") continue;
    let row: unknown;
    try {
      row = JSON.parse(line);
    } catch {
      return deferNow("ledger row needs Python to read");
    }
    if (typeof row !== "object" || row === null || Array.isArray(row)) continue;
    const seen: Seen = { row: new Map(Object.entries(row)), line };
    const event = seen.row.get("event");
    const stored = seen.row.get("role");
    const owner = typeof stored === "string" && ROLES.includes(stored) ? stored : "implementer";
    if ((event !== "select" && event !== "complete") || owner !== role) continue;
    if (seen.row.get("repo") !== repo || seen.row.get("ref") !== ref) continue;
    if (event === "select") {
      delete current.complete;
      current.select = seen;
    } else current.complete = seen;
  }
  return current;
}
