// The ledger side of `_blocked_item_advisory` (orch_item.py): whether a friction or failure row was
// logged for one of a row's `(repo, ref)` keys since the row was last unblocked, and not after now.
import { preference } from "../../core/entry.ts";
import { pythonRegex } from "../../parity/regex.ts";
import type { PyJson } from "../landing/forge/py-json.ts";
import { timeOf } from "../retro/start-state.ts";
import { ledgerRefKey } from "../review/ledger-fields.ts";
import { reviewEntries } from "../review/ledger-read.ts";
import { deferNow } from "../shared/result.ts";
import type { LogAssets } from "./log-assets.ts";

/** A name `_repo_key` leaves as it is. */
const PLAIN = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*\Z`);

/** One `(repo, ref)` key as a set member. */
export const refKey = (repo: string, ref: string): string => `${repo}\n${ref}`;

/** `_alias_repo(raw, aliases)`, which keeps `raw` as written when no alias names its key. */
function aliasOf(raw: PyJson | undefined, assets: LogAssets): string | undefined {
  if (typeof raw !== "string") return undefined;
  if (PLAIN.test(raw)) return assets.repoKey(raw);
  const aliases = preference(assets.assets, "ledger.repo_aliases");
  const none = aliases === undefined || (aliases instanceof Map && aliases.size === 0);
  return none ? raw : deferNow("a ledger repository with a path needs Python");
}

/**
 * The scan of `iter_entries()`: a friction or failure row whose repo (through the aliases) and ref
 * key make one of `refs`, stamped from `since` (the row's unblock time) up to `now`.
 */
export function frictionLogged(
  ledger: string,
  assets: LogAssets,
  refs: ReadonlySet<string>,
  since: PyJson | undefined,
  now: number,
): boolean {
  const cutoff = timeOf(since);
  const keys = new Set([...refs].map((key) => key.slice(key.indexOf("\n") + 1)));
  let logged = false;
  // Every line is read, as Python does, so a rotation while reading still defers.
  for (const [, row] of reviewEntries(ledger, { events: ["friction", "failure"], strict: false })) {
    const ref = ledgerRefKey(row.get("ref"));
    if (logged || ref === null || !keys.has(ref)) continue;
    const repo = aliasOf(row.get("repo"), assets);
    if (repo === undefined || !refs.has(refKey(repo, ref))) continue;
    const when = timeOf(row.get("ts"));
    logged = when !== undefined && (cutoff === undefined || cutoff.ms <= when.ms) && when.ms <= now;
  }
  return logged;
}
