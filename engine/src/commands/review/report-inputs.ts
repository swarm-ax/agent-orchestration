// What the round report reads under the review lock before the new row is visible: _report_inputs,
// _finding_total and _selected_rung in orch_review_rounds.py. The ledger entries (read with
// strict=True, so a read error propagates), the identity router's row check and the redesign
// evidence are hooks.
import { isProviderModelEffort, pyStrip } from "../../commands-dispatch/pycompat.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { aliasRepo } from "../landing/identity.ts";
import type { Aliases } from "../landing/identity.ts";
import { historical, roundEvidence } from "./moved.ts";
import type { Positioned } from "./moved.ts";
import { isMap, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import type { CapSnapshot } from "./report-cap.ts";
import { Defer, isAscii } from "./report-text.ts";
import { REVIEW_BLOCKING_CLASSES } from "./report.ts";
import { runKey } from "./resolutions.ts";
import { need, pyEquals, PythonRaises } from "./values.ts";

const ROLES = ["implementer", "reviewer", "orchestrator", "unknown"];
const BLOCKING: readonly string[] = REVIEW_BLOCKING_CLASSES;
export const UNKNOWN_RUNG = "<provider:model@effort>";

export interface InputHooks {
  /** `iter_entries(strict=True)`: each row with its ledger position. */
  readonly entries: () => Iterable<Positioned<number>>;
  /** The identity router's `compare_row(change, row, admitted, reader, repo)`. */
  readonly shadowMatch: (row: Row, admitted: boolean, reader: string) => boolean;
  /** `redesign_rounds(core, path, assets, repo, ref)`. */
  readonly redesignRounds: () => readonly Row[];
}

/** `_entry_role(row)`. */
export const entryRole = (row: Row): unknown =>
  typeof row.role === "string" && ROLES.includes(row.role) ? row.role : "implementer";

/** `_ledger_ref_key(ref)`. */
export const ledgerRefKey = (ref: unknown): string | null =>
  typeof ref === "string" && pyStrip(ref) !== "" ? cleanRef(ref) : null;

/** `_parse_pme(value, allow_slash=True)[1]`: the model of a `provider:model@effort` rung. */
function rungModel(value: string): string | undefined {
  if (!isAscii(value)) throw new Defer("_parse_pme needs str.isprintable and str.isspace");
  if (!isProviderModelEffort(value)) return undefined;
  const text = pyStrip(value);
  const pair = pyStrip(text.slice(0, text.lastIndexOf("@")));
  const colon = pair.indexOf(":");
  return pyStrip(pair.slice((colon >= 0 ? colon : pair.indexOf("/")) + 1));
}

/** The sum of positive blocking finding counts in one row's `finding_classes`. */
function blocking(row: Row): number {
  const classes = truthy(row.finding_classes) ? row.finding_classes : {};
  if (!isMap(classes)) throw new PythonRaises("finding classes are not a map", "AttributeError");
  let total = 0;
  for (const [kind, value] of Object.entries(classes))
    if (BLOCKING.includes(kind) && Number.isSafeInteger(value) && (value as number) > 0)
      total += value as number;
  return total;
}

export interface Scope {
  readonly repo: unknown;
  readonly ref: unknown;
  readonly implementer: unknown;
  readonly aliases: Aliases;
}

/** `_finding_total(...)`: blocking findings against the implementer since its last escalation. */
export function findingTotal(scope: Scope, pending: Row | undefined, hooks: InputHooks): number {
  const { repo, ref, implementer, aliases } = scope;
  if (!truthy(implementer) || !truthy(repo)) return 0;
  const key = ledgerRefKey(ref);
  const scoped: Positioned<number>[] = [];
  for (const [position, row] of hooks.entries()) {
    if (row.event !== "review-round" && row.event !== "escalate") continue;
    const admitted = aliasRepo(row.repo, aliases) === repo && ledgerRefKey(row.ref) === key;
    if (hooks.shadowMatch(row, admitted, "finding_total")) scoped.push([position, row]);
  }
  if (pending !== undefined && truthy(pending))
    scoped.push([(scoped.at(-1)?.[0] ?? -1) + 1, { ...pending, exact_run: true }]);
  const escalated = scoped.map(
    ([, row]) => row.event === "escalate" && entryRole(row) === "implementer",
  );
  const start = escalated.lastIndexOf(true) + 1;
  const current = scoped.slice(start).filter(([, row]) => row.event === "review-round");
  const rounds = new Map<string | number, Row>();
  for (const [position, row] of historical(current, { evidence: roundEvidence }))
    rounds.set(runKey(row.run_id) ?? position, row);
  let total = 0;
  for (const row of rounds.values())
    if (pyEquals(row.implementer, implementer)) total += blocking(row);
  if (!Number.isSafeInteger(total)) throw new Defer("a finding total past 2**53");
  return total;
}

/** `_selected_rung(...)`: the last implementer selection of this ref, as a rung. */
export function selectedRung(scope: Scope, hooks: InputHooks): string {
  const { repo, ref, implementer, aliases } = scope;
  let rung: string | undefined;
  for (const [, row] of hooks.entries()) {
    if (row.event !== "select" || entryRole(row) !== "implementer") continue;
    const admitted = aliasRepo(row.repo, aliases) === repo && pyEquals(row.ref, ref);
    if (!hooks.shadowMatch(row, admitted, "rounds")) continue;
    const candidate = truthy(row.effective) ? row.effective : row.requested;
    const model = typeof candidate === "string" ? rungModel(candidate) : undefined;
    if (model !== undefined && (!truthy(implementer) || model === implementer))
      rung = candidate as string;
  }
  return rung ?? UNKNOWN_RUNG;
}

export interface ReportInputs {
  readonly snapshot: CapSnapshot | undefined;
  readonly total: number;
  /** None with a cap decision or without a snapshot. */
  readonly rung: string | undefined;
}

/** `_report_inputs(...)`. */
export function reportInputs(
  input: {
    readonly record: Row;
    readonly effective: Row;
    readonly previous: Row | undefined;
    readonly aliases: Aliases;
    readonly snapshot: CapSnapshot | undefined;
  },
  hooks: InputHooks,
): ReportInputs {
  const { record, effective, previous, aliases, snapshot } = input;
  if (snapshot === undefined) return { snapshot, total: 0, rung: undefined };
  const [repo, ref] = [need(record, "repo"), need(record, "ref")];
  const implementer = effective.implementer;
  if (truthy(effective.cap_decision)) {
    if (effective.cap_decision !== "close-and-redesign")
      return { snapshot, total: 0, rung: undefined };
    return { snapshot: { ...snapshot, rounds: hooks.redesignRounds() }, total: 0, rung: undefined };
  }
  const pending = pyEquals(effective, previous) ? undefined : effective;
  const scope = { repo, ref, implementer, aliases };
  return { snapshot, total: findingTotal(scope, pending, hooks), rung: selectedRung(scope, hooks) };
}
