// The ref `escalate` takes: how the item readers spell it and which rows can prove a typed label.
import { localPlanRef } from "../commands-dispatch/verdict-subject.ts";
import { portedRef } from "../commands/ledger/attempt.ts";
import { ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { PR_DASH } from "../commands/review/scope-ref.ts";
import { isRecord } from "../host/other-identity.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { Escalation } from "./escalate-step.ts";
import type { HeldItem } from "./select-holds.ts";
import type { SelectHost } from "./select-host.ts";
import { deferNow } from "./types.ts";

const SPACED_PR = pythonRegex(String.raw`^pr +[1-9][0-9]{0,31}\Z`, "i");
/** `github.com/owner/name#item`, or a pull request or issue URL. */
const CLAIMED = pythonRegex(
  String.raw`^(?:github\.com/[a-z0-9-]+/[a-z0-9_.-]+#[A-Za-z0-9][A-Za-z0-9_.:-]*|https://github\.com/[a-z0-9-]+/[a-z0-9_.-]+/(?:pull|issues)/[1-9][0-9]{0,8})\Z`,
);
/** Words the ledger joins with a hyphen, such as a branch name. */
const JOINED = pythonRegex(String.raw`^[A-Za-z0-9][A-Za-z0-9._-]*(?:[/ ][A-Za-z0-9._-]+)+\Z`);
const MAX_REF = 64;
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);

/** The item under its ledger label, as the history compares it. A URL names its number too. */
export function labelledItem(item: HeldItem["item"], ref: string): HeldItem["item"] {
  const { claimItem = "", number = DIGITS.test(claimItem) ? claimItem : undefined } = item;
  return { ...item, ref, number };
}

/** A claim on a repository no remote proves is Python's to judge, in the URL forms too. In a given
 * checkout it decides nothing while no ledger row names the item. */
export function requireProvenClaim(
  { item }: HeldItem,
  host: SelectHost,
  checkout: string | undefined,
): void {
  if (item.claimItem === undefined || item.identity.kind !== "unverified") return;
  const named = (row: (typeof host.rows)[number]): boolean =>
    [row.ref, row.ref_identity].some((value) => item.names(JSON.stringify(value ?? "")));
  if (checkout === undefined || [...host.rows, ...host.unranked].some(named))
    deferNow("no remote proves the ref");
}

/** The spelling the item readers take: a claim as typed, or the label of a local ref. */
export function readRef(raw: string, label: string): string {
  // Cleaning can shorten a ref the identity keeps as typed, so the limit is on both.
  if (raw.length > MAX_REF) deferNow("escalation ref or checkout");
  if (portedRef(raw) || (SPACED_PR.test(raw) && PR_DASH.test(label))) return label;
  if (CLAIMED.test(raw) || localPlanRef(raw)) return raw;
  const local = portedRef(label) && !PR_DASH.test(label);
  return JOINED.test(raw) && local ? label : deferNow("escalation ref or checkout");
}

/** A row under the item's clean label proves nothing for a label typed another way (`fix/x`). */
export function requireTypedLabel(host: SelectHost, { item }: HeldItem, call: Escalation): void {
  const { kind, local_id: typed } = item.identity;
  if (kind !== "local" || typed === call.ref) return;
  const counted = (row: (typeof host.rows)[number]): boolean =>
    row.event === "review-round" ||
    row.event === "review-cap" ||
    (row.event === "escalate" && call.cause === "findings");
  const unproven = (row: (typeof host.rows)[number]): boolean =>
    counted(row) &&
    ledgerRefKey(row.ref) === call.ref &&
    !(isRecord(row.ref_identity) && row.ref_identity.local_id === typed);
  if ([...host.rows, ...host.unranked].some(unproven)) deferNow("escalation review hold");
}
