// The review rounds of a ref on the record path: `_review_rows` and `remember_round`
// (orch_review_rounds.py), the raw-row checks of `orch_review_adjudicate.attach`, and `cap_ref_key`
// (orch_review_cap.py), which keys the peer rounds an incoming turn is compared with.
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { aliasRepo } from "../landing/identity.ts";
import type { Aliases } from "../landing/identity.ts";
import type { Entry } from "./ledger-read.ts";
import { historical, roundEvidence } from "./moved.ts";
import type { Peer, Positioned } from "./moved.ts";
import { truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { reviewRowShape, runKey } from "./resolutions.ts";
import { reviewRow } from "./row-types.ts";

// `re.fullmatch(r"(?:pr-|.*#)([0-9]+)", ref.strip(), re.I)` with the strip and `lstrip("0") or "0"`
// folded in.
const CAP_NUMBER = pythonRegex(String.raw`^\s*(?:pr-|.*#)0*([0-9]+)\s*\Z`, "i");

/** `cap_ref_key`: one key for every spelling of a pull request number. */
export function capRefKey(ref: unknown): string | undefined {
  const key = typeof ref === "string" ? cleanRef(ref) : null;
  if (key === null || typeof ref !== "string") return undefined;
  const digits = CAP_NUMBER.exec(ref)?.[1];
  return digits === undefined ? key : `PR-${digits}`;
}

export interface RoundsInput {
  readonly repo: string;
  readonly ref: string;
  readonly event: string;
  /** The checkout's repository names, aliases applied (`checkout_identity` and `ref_rows`). */
  readonly names: ReadonlySet<string>;
  readonly aliases: Aliases;
  /** The incoming turn's run ID; a review round also collects the peer rounds. */
  readonly candidate?: string | undefined;
  /** `validate=True`: every round, not only a range-diff one, must have the recorded shape. */
  readonly validate?: boolean;
  /** `_refs.shadow_match(row, admitted, reader, repo)`; without an identity snapshot, `admitted`. */
  readonly shadowMatch: (row: Row, admitted: boolean, reader: string) => boolean;
}
export type ReviewRows =
  | { readonly kind: "invalid"; readonly message: string }
  | { readonly kind: "rows"; readonly rows: readonly Row[]; readonly peers: readonly Peer[] };

const invalid = (message: string): ReviewRows => ({ kind: "invalid", message });
const ranged = (row: Row) =>
  ["scope", "old_base", "old_head"].some((key) => Object.hasOwn(row, key));
/** `str(row_ref)` for the JSON types a validated `ref` can hold. */
const pyStr = (value: unknown): string => (typeof value === "string" ? value : "None");

interface Scanned {
  readonly matched: Positioned<readonly [number, unknown]>[];
  readonly peers: Map<string, Peer>;
}

/** The loop of `_review_rows`: the rounds of the ref, and the peers under `target` when given. */
function scan(entries: readonly Entry[], input: RoundsInput, target: string | undefined): Scanned {
  const out: Scanned = { matched: [], peers: new Map() };
  for (const [pos, raw] of entries) {
    if (raw.get("event") !== input.event) continue;
    const row = reviewRow(raw);
    const name = aliasRepo(row.repo, input.aliases);
    const named = name !== null && input.names.has(name);
    if (input.shadowMatch(row, named && row.ref === input.ref, input.event))
      out.matched.push([[pos, row.ref], row]);
    if (target === undefined) continue;
    if (!input.shadowMatch(row, named && capRefKey(row.ref) === target, "peers")) continue;
    const original = runKey(row.run_id);
    out.peers.set(JSON.stringify([row.ref ?? null, original ?? null]), [row.ref, original, row]);
  }
  return out;
}

/** `_review_rows(path, repo, ref, event=..., strict=True, names=..., candidate=..., peers=...)`. */
export function reviewRows(entries: readonly Entry[], input: RoundsInput): ReviewRows {
  // `if candidate:` — an empty run ID collects no peers.
  const collect = input.candidate !== undefined && input.candidate !== "";
  const target = collect ? capRefKey(input.ref) : undefined;
  if (collect && target === undefined) throw new Defer("a ref without a cap key");
  const { matched, peers } = scan(entries, input, target);
  const rounds = new Map<string, Row>();
  const evidence = { evidence: roundEvidence, candidate: input.candidate };
  for (const slot of historical(matched, evidence)) {
    const [[pos, ref], row] = slot;
    if ((input.validate === true || ranged(row)) && !reviewRowShape(row))
      return invalid("repair the malformed review round in the review ledger");
    rounds.set(JSON.stringify([pyStr(ref), runKey(row.run_id) ?? pos]), row);
  }
  const rows = Array.from(rounds.values());
  if (rows.some((row) => Object.hasOwn(row, "_adjudications")))
    return invalid("remove injected dispositions from the raw review ledger and rerun land-check");
  if (rows.some((row) => truthy(row.adjudication_ids)))
    throw new Defer("adjudicated rounds need the adjudication history");
  return { kind: "rows", rows, peers: Array.from(peers.values()) };
}
