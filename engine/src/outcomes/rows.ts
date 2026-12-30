import { isPrintableText } from "../commands/landing/forge/forge-text.ts";
import { aliasRepo } from "../commands/landing/identity.ts";
// The ledger rows of the outcome join: `_compact` of orch_selection_history.py and its field readers.
import { entryRole, ledgerRefKey } from "../commands/review/ledger-fields.ts";
import { deferNow } from "../commands/shared/result.ts";
import { withoutPython } from "../commands/shared/standalone.ts";
import { strip } from "../core/yaml.ts";
import { parseInstant } from "../supervision/text.ts";

export type Row = Record<string, unknown>;
export type Aliases = ReadonlyMap<string, string>;

export const HANDBACK_OUTCOMES: readonly unknown[] = ["incomplete", "blocked-design"];
const OUTCOMES: readonly unknown[] = [
  "ok",
  "failed",
  "quota",
  "stall",
  "rework",
  ...HANDBACK_OUTCOMES,
];
/** Events Python keeps whole, whatever their role. */
const WHOLE: readonly unknown[] =
  "select-receipt dispatch-check revert quota-sample capacity-success ReviewFindingAdjudicated".split(
    " ",
  );
/** `_FIELDS` for the other events Python ranks: each line an event, then the keys it keeps. */
const TABLE = `select provider model effort effective complexity risk run_id worker_run executed_model verified
review-round run_id patch_id charge_v1 hygiene_delta lineage_depth carb_decision carb_state version_target budget_key version_diff preserved_from delta_from implementer implementer_run implementer_effort model complexity risk result finding_classes items adjudication_ids scope base head red_ci cap_decision full_rebase cap_cycle cap_selection unexecuted provider effort candidate_manifest_sha256
review-cap
capacity
complete outcome effective run_id provider model effort complexity risk failure_class
escalate from to run_id cause
friction failure_class run_id
stalled-tick classification run_id`;
const FIELDS = new Map<unknown, string>(
  TABLE.split("\n").map((line) => {
    const [event, ...keys] = line.split(" ");
    return [event, keys.join(" ")];
  }),
);
const COMMON = "event repo ref ref_identity ts exact_run";
// With one of the keys below a failure may be capability evidence, which Python reshapes.
const FAILURES: readonly unknown[] = ["failure", "friction"];
const CAPABILITY = ["field", "capability_field", "mismatches", "missing"];

const truthy = (value: unknown): boolean =>
  Boolean(value) && (typeof value !== "object" || Object.keys(value as object).length > 0);
const pick = (row: Row, keys: string): Row => {
  const kept = keys.split(" ").filter((key) => Object.hasOwn(row, key));
  return Object.fromEntries(kept.map((key) => [key, row[key]]));
};

/** Without Python the correction flow is retired, so its row takes no part. */
const correction = (): undefined => {
  if (!withoutPython()) deferNow("identity corrections need Python");
};

/** `_compact`: the row Python ranks and gives a position, also when the join ignores it. */
export function outcomeRow(row: Row): Row | undefined {
  const { event } = row;
  // Corrections rewrite the identity of earlier rows; the engine does not replay them.
  if (event === "identity-correction") return correction();
  if (FAILURES.includes(event) && CAPABILITY.some((key) => key in row))
    return deferNow("capability evidence needs Python");
  if (WHOLE.includes(event) || (event === "select" && row.role === "reviewer" && truthy(row.base)))
    return row;
  const fields = FIELDS.get(event);
  if (fields === undefined) return undefined;
  if (event === "review-round")
    return pick(
      row,
      `${COMMON} ${fields}${truthy(row.cap_cycle) ? " role dirty evidence report" : ""}`,
    );
  if (event !== "capacity" && entryRole(row) !== "implementer") {
    // Another role's completion only clears capacity.
    const cleared = { ...pick(row, "event ts provider model outcome"), event: "capacity-success" };
    return event === "complete" ? cleared : undefined;
  }
  if (event === "complete" && !OUTCOMES.includes(row.outcome)) return undefined;
  if (event === "friction" && row.failure_class !== "context-cap") return undefined;
  if (event === "stalled-tick" && row.classification !== "stalled") return undefined;
  return pick(row, `${COMMON} ${fields}`);
}

/** `_text(row, key)`: a printable string that is not blank. */
export function text(row: Row, key: string): string | null {
  const value = row[key];
  if (typeof value !== "string" || strip(value) === "") return null;
  return isPrintableText(value) ? value : null;
}

export type Item = { repo: string; ref: string };

/** `_item`: the repository and ref an attempt belongs to. */
export function itemOf(aliases: Aliases, row: Row): Item | undefined {
  const repo = aliasRepo(text(row, "repo"), aliases);
  const ref = ledgerRefKey(row.ref);
  return repo !== null && repo !== "" && ref !== null ? { repo, ref } : undefined;
}

/** `_ts`: a row's instant in microseconds, UTC when it names no offset. */
export function stampOf(value: unknown): number | undefined {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") return deferNow("a timestamp is not text");
  const read = parseInstant(value.replaceAll("Z", "+00:00"));
  if (read === undefined && value.includes("W")) return deferNow("a week date, which Python reads");
  return read?.micros;
}
