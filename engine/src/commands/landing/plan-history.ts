// Plan labels, and the ledger rows under them that the native landing can answer for.
import { isAscii, isPrintable } from "../../commands-dispatch/pycompat.ts";
import { pythonRegex as rx } from "../../parity/regex.ts";
import type { Entry } from "../review/ledger-read.ts";
import { isCommitSha, isTelemetry } from "../review/refs.ts";
import { Defer } from "../review/report-text.ts";
import { reviewRowShape, runKey } from "../review/resolutions.ts";
import { reviewRow } from "../review/row-types.ts";
import type { Aliases } from "./identity.ts";
import { isPlainRef } from "./plain-ref.ts";

const SHORT = rx(String.raw`^(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const FLAT = rx("^https?:-", "i");
export const claim = (ref: string): boolean =>
  ref.includes("#") || ref.includes("://") || FLAT.test(ref) || SHORT.test(ref);
export const safe = (ref: string): boolean =>
  ref.length > 0 && ref.trim() === ref && isPrintable(ref);
export const local = (ref: string): boolean => isAscii(ref) && isPlainRef(ref) && !claim(ref);

/** Review fields whose evidence only Python reads. */
export const deferredFields: readonly string[] =
  "scope old_base old_head candidate_sha256 candidate_manifest_sha256 unexecuted adjudication_ids".split(
    " ",
  );
const receiptFields = new Set("event repo ref ref_identity base head ts model role".split(" "));

// A forge boundary also needs Python. Only a fully local history can prove its absence.
export function localIdentity(row: Entry[1], aliases: Aliases): readonly [string, string] {
  const name = row.get("ref");
  const rawRepo = row.get("repo");
  if (typeof name !== "string" || !local(name) || !safe(name) || typeof rawRepo !== "string")
    throw new Defer("plan transfer ledger identity");
  const project = aliases.get(rawRepo) ?? rawRepo;
  if (project.trim() === "") throw new Defer("plan transfer ledger identity");
  const id = row.get("ref_identity");
  if (
    id !== undefined &&
    (!(id instanceof Map) ||
      id.size !== 4 ||
      id.get("version") !== 1 ||
      id.get("kind") !== "local" ||
      id.get("local_id") !== name ||
      id.get("namespace") !== rawRepo)
  )
    throw new Defer("plan transfer ledger identity");
  return [project, name];
}

const fullSha = (value: unknown) => typeof value === "string" && isCommitSha(value);

function simpleRound(raw: Entry[1]): boolean {
  if (raw.get("dirty") !== false || deferredFields.some((key) => raw.has(key))) return false;
  const row = reviewRow(raw, { allowFloat: true });
  return reviewRowShape(row) && runKey(row.run_id) !== undefined;
}

// Plan rows skip the entry checks of the forge ref, and authorRuns, scopeRows and receiptFor
// read only that ref. Hand off any plan evidence they would miss, on a locked reread too.
export function requireSimpleHistory(entries: readonly Entry[], label: string): void {
  for (const [, row] of entries) {
    if (row.get("ref") !== label) continue;
    const event = row.get("event");
    if (event === "review-cap" || event === "friction" || isTelemetry(event)) continue;
    if (event !== "review-round" && event !== "implementation")
      throw new Defer("plan transfer author evidence");
    // The scope index folds SHAs that every later reader compares exactly.
    const exact = fullSha(row.get("base")) && fullSha(row.get("head"));
    if (event === "review-round") {
      if (!exact || !simpleRound(row)) throw new Defer("plan transfer review round");
    } else if (!exact || Array.from(row.keys()).some((key) => !receiptFields.has(key)))
      throw new Defer("plan transfer author evidence");
  }
}
