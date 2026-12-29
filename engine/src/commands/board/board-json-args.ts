import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../selection/types.ts";

export const DEFAULT_LIMIT = 16_384;
const MIN_LIMIT = 2048;
export const OPTIONAL_BOARD_FIELDS: readonly string[] = ["backlog", "close_due"];

const LANGUAGE_RE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const LIMIT_RE = pythonRegex(String.raw`^\s*\+?[0-9]+\s*\Z`);
const CURSOR_RE = pythonRegex(String.raw`^p([1-9][0-9]{0,8})-([a-f0-9]{16})\Z`);
const FIELD_RE = pythonRegex(String.raw`^[a-z][a-z0-9_]*\Z`);
const JSON_OPTS: readonly string[] = ["--limit", "--cursor", "--fields"];

export const isBoardLanguage = (value: string): boolean => LANGUAGE_RE.test(value);

type BoardCursor = { offset: number; sig: string };
export type BoardJsonOptions = {
  limit: number;
  cursor: BoardCursor | undefined;
  fields: readonly string[] | undefined;
};

function parseLimit(value: string): number | undefined {
  if (!LIMIT_RE.test(value)) return undefined;
  const limit = Number(value.trim());
  if (!Number.isSafeInteger(limit) || limit < MIN_LIMIT) return undefined;
  return limit;
}

function parseCursor(value: string): BoardCursor | undefined {
  const match = CURSOR_RE.exec(value);
  if (match === null) return undefined;
  return { offset: Number(match[1]), sig: match[2] ?? "" };
}

function parseFields(value: string): string[] | undefined {
  const seen = new Set<string>();
  const fields: string[] = [];
  for (const field of value.split(",")) {
    if (!FIELD_RE.test(field)) return undefined;
    if (!seen.has(field)) {
      seen.add(field);
      fields.push(field);
    }
  }
  return fields;
}

function validateJsonFlag(name: string, value: string): void {
  const valid =
    name === "--limit"
      ? parseLimit(value) !== undefined
      : name === "--cursor"
        ? parseCursor(value) !== undefined
        : parseFields(value) !== undefined;
  if (!valid) deferNow("flag value needs argparse");
}

/** Validate every occurrence of `--limit`, `--cursor`, and `--fields` in `argv`, matching argparse. */
export function checkJsonRawArgs(argv: readonly string[]): void {
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (!token.startsWith("--")) continue;
    const cut = token.indexOf("=");
    const name = cut < 0 ? token : token.slice(0, cut);
    if (!JSON_OPTS.includes(name)) continue;
    const value = cut < 0 ? argv[++at] : token.slice(cut + 1);
    if (value === undefined) deferNow("flag value needs argparse");
    validateJsonFlag(name, value);
  }
}

export function readJsonOptions(flags: ReadonlyMap<string, string | true>): BoardJsonOptions {
  const rawLimit = flags.get("--limit");
  const limit = typeof rawLimit === "string" ? parseLimit(rawLimit) : DEFAULT_LIMIT;
  if (limit === undefined) deferNow("flag value needs argparse");
  const rawCursor = flags.get("--cursor");
  const cursor = typeof rawCursor === "string" ? parseCursor(rawCursor) : undefined;
  if (rawCursor !== undefined && cursor === undefined) deferNow("flag value needs argparse");
  const rawFields = flags.get("--fields");
  const fields = typeof rawFields === "string" ? parseFields(rawFields) : undefined;
  if (rawFields !== undefined && fields === undefined) deferNow("flag value needs argparse");
  return { limit, cursor, fields };
}

export function hasJsonOnlyFlag(flags: ReadonlyMap<string, string | true>): boolean {
  return JSON_OPTS.some((flag) => flags.has(flag));
}
