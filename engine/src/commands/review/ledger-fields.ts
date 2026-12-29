// Field readers of a ledger row that code compiled natively shares with the round report, whose
// module pulls in more than scriptc compiles.
import { isAscii, isPrintable, pyStrip } from "../../commands-dispatch/pycompat.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { Defer } from "./report-text.ts";

export { runKey } from "../shared/run-id.ts";

const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];

/** `_entry_role(row)`. */
export const entryRole = (row: Record<string, unknown>): unknown =>
  typeof row.role === "string" && ROLES.includes(row.role) ? row.role : "implementer";

/** `_ledger_ref_key(ref)`. */
export const ledgerRefKey = (ref: unknown): string | null =>
  typeof ref === "string" && pyStrip(ref) !== "" ? cleanRef(ref) : null;

export type Pme = readonly [provider: string, model: string, effort: string];

export const EFFORTS = ["none", "low", "medium", "high", "xhigh", "max", "ultra"];

/** `_parse_pme(value, allow_slash=True)`: `provider:model@effort`, or with a slash. */
export function parsePme(value: unknown, unknown = false, allowSlash = true): Pme | undefined {
  if (typeof value !== "string") return undefined;
  if (!isAscii(value)) throw new Defer("_parse_pme reads str.isprintable and str.strip");
  const text = pyStrip(value);
  if (text === "" || !isPrintable(value) || value.includes(";")) return undefined;
  const at = text.lastIndexOf("@");
  const pair = pyStrip(text.slice(0, Math.max(at, 0)));
  const cut = pair.includes(":") || !allowSlash ? pair.indexOf(":") : pair.indexOf("/");
  if (at < 0 || cut < 0) return undefined;
  const [provider, model] = [pyStrip(pair.slice(0, cut)), pyStrip(pair.slice(cut + 1))];
  const effort = pyStrip(text.slice(at + 1)).toLowerCase();
  if (provider === "" || model === "" || provider.includes(" ")) return undefined;
  const known = EFFORTS.includes(effort) || (unknown && effort === "unknown");
  return known ? [provider, model, effort] : undefined;
}
