// `#782` receipts carry `exact_shorthand`; Python never writes it for the bare `782`, so its own
// dispatch-check refuses the ref that select was given. The receipt still proves the spelling:
// only `782` leaves this label with this identity (`pr 782` and `#782` keep another label).
import { unverified } from "../commands/ledger/attempt.ts";
import { sameIdentity } from "../host/other-identity.ts";
import { pythonRegex } from "../parity/regex.ts";

const BARE_NUMBER = pythonRegex(String.raw`^[1-9][0-9]{0,8}\Z`);

type Row = Readonly<Record<string, unknown>>;

/** Whether the row names a bare number under the exact identity that select gives one. */
export const isBareNumberRow = (row: Row): boolean =>
  typeof row.ref === "string" &&
  BARE_NUMBER.test(row.ref) &&
  sameIdentity(row.ref_identity, unverified(row.ref));

/** The receipt as read for `ref`, with its own bare number held to the rules of an exact shorthand.
 * Another ref, or a receipt that states the marker, a range or a shadow, keeps its own rules. */
export function withBareNumber(row: Row, ref: string): Row {
  const plain = ["exact_shorthand", "base", "head", "ref_shadow"].every(
    (key) => (row[key] ?? null) === null,
  );
  return row.ref === ref && plain && isBareNumberRow(row) ? { ...row, exact_shorthand: true } : row;
}
