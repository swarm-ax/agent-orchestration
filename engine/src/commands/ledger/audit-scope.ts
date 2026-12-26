// What a ledger audit of one repository compares: stored names under the aliases, and the last retro.
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";

/** A repository name `_repo_key` and `_PATHISH` leave alone, of any length. */
const NAMED = pythonRegex(String.raw`^[A-Za-z0-9_-][A-Za-z0-9._-]*\Z`);

/** `_ledger_gaps(..., repo, aliases, cutoff)`: one repository, reported past its last closed retro. */
export type AuditScope = {
  repo: string;
  /** The row that closed the last retro; -1 without one. */
  lastRow: number;
  /** Whether a snapshot's stamp is later than that row's. */
  after: (stamp: unknown) => boolean;
};
export type Named = { name: string | undefined; mapped: string | undefined };

/** `_alias_repo` of a stored name, its label cut as `_shown` cuts it. */
export function scopedName(raw: unknown, repoKey: (name: string) => string): Named {
  if (typeof raw !== "string" || raw === "") return { name: undefined, mapped: undefined };
  if (!NAMED.test(raw)) return deferNow("repository name needs Python");
  const name = raw.length > 50 ? `${raw.slice(0, 49)}…` : raw;
  return { name, mapped: repoKey(raw) };
}
