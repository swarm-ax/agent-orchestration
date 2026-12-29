// Which `scope --ref` labels the engine files itself, and what the ledger already holds for one.
import { readFileSync, statSync } from "node:fs";
import { relative } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { reviewsLockPath } from "../landing/forge/state-files.ts";
import { plainLabel, safeRef } from "../ledger/attempt.ts";
import { toplevel, type Where } from "../ledger/log-repo.ts";
import { LEDGER_LOCK } from "../ledger/store.ts";
import { reviewEntries } from "./ledger-read.ts";
import * as h from "./node-round-helpers.ts";

export type Receipt = Record<string, string> & {
  repo: string;
  ref: string;
  base: string;
  head: string;
  role: string;
  family: string;
};

/** The only new spellings answered here: ASCII words one space apart. */
const WORDS = pythonRegex(String.raw`^[A-Za-z][A-Za-z0-9_-]*(?: [A-Za-z0-9_-]+)*\Z`);
/**
 * Python reads `a-pull-b` as a flattened forge URL and takes `item` for no ref at all: a repeat
 * does not find the first receipt, and forge rows can hold it.
 */
const UNPROVEN = pythonRegex(String.raw`pull|issue|merge_request|^item\Z`, "i");

const names = (name: unknown, raw: string, key: string): boolean =>
  h.isStr(name) && (name === raw || cleanRef(name) === key);

/**
 * `raw` is the spelling as typed. Another label that names it, or cleans to the same key, is left
 * to Python's identity rules.
 */
export function prior(
  path: string,
  row: Receipt,
  raw: string,
): "identity" | "multiple" | "conflict" | "repeat" | "new" {
  let seen = false;
  let conflict = false;
  for (const [, entry] of reviewEntries(path, { strict: true, validate: true })) {
    const id = entry.get("ref_identity");
    const local: unknown = id instanceof Map ? id.get("local_id") : undefined;
    const label = entry.get("ref");
    if (label !== row.ref) {
      if ([label, local].some((name) => names(name, raw, row.ref))) return "identity";
      continue;
    }
    if (
      entry.get("repo") !== row.repo ||
      !(id instanceof Map) ||
      id.size !== 4 ||
      id.get("version") !== 1 ||
      id.get("kind") !== "local" ||
      id.get("namespace") !== row.repo ||
      local !== raw ||
      entry.has("ref_shadow")
    )
      return "identity";
    if (
      entry.get("event") !== "implementation" ||
      entry.get("base") !== row.base ||
      entry.get("head") !== row.head
    )
      continue;
    if (seen) return "multiple";
    seen = true;
    conflict = Object.entries(row).some(([key, value]) => entry.get(key) !== value);
  }
  return conflict ? "conflict" : seen ? "repeat" : "new";
}

/**
 * The key Python files `raw` under, keeping it as typed in the identity; undefined for anything
 * that may name a forge item, a path or a number, which meets Python's claim and plan rules.
 */
export function filedLabel(raw: string): string | undefined {
  const clean = cleanRef(raw) ?? "";
  const known = safeRef(raw) || (WORDS.test(raw) && plainLabel(raw, clean));
  return known && !UNPROVEN.test(clean) ? clean : undefined;
}

// Initialised, in rollback mode (header bytes 18 and 19) and at user_version 1 (offset 60): taking
// such a lock leaves its bytes as they are. Read as bytes, since SQLite may write on open.
function settled(lock: string): boolean {
  if (statSync(lock, { throwIfNoEntry: false })?.isFile() !== true) return false;
  const head = readFileSync(lock);
  return (
    head.length >= 100 &&
    head.toString("latin1", 0, 16) === "SQLite format 3\0" &&
    head[18] === 1 &&
    head[19] === 1 &&
    head.readUInt32BE(60) === 1
  );
}

/** Why Python must file a new label, decided without opening or writing anything. */
export function newLabelDefer(real: string, raw: string, where: Where): string | undefined {
  if (safeRef(raw)) return undefined;
  // Python writes the receipt before it takes the diff, which a ledger in the checkout is part of.
  const top = toplevel(where);
  if (top === undefined || !relative(top, real).startsWith("../"))
    return "scope ledger inside checkout";
  // Any other lock would be created, initialised or converted, and a late defer cannot undo that.
  return [reviewsLockPath(real), real + LEDGER_LOCK].every(settled)
    ? undefined
    : "scope lock setup";
}
