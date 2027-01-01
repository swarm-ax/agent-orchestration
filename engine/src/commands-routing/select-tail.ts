// Fail-closed tail-guard predicate for a tracked `select`, reviewer or implementer: wraps
// `tail-guard.ts` with `selectHold` checks and the isolated F4 select-only outcome/capability
// predicate. Calibration, measured cost and pacing are ranking inputs: they hold as of the read.
import { repoAliases } from "../commands/landing/identity.ts";
import {
  createInvalidates,
  type TailInvalidates,
  type TailRow,
} from "../commands/review/tail-guard.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import { cleanRef } from "../projection/clean-ref.ts";
import type { Item } from "./select-subject.ts";

const SLOT_EVENTS: readonly unknown[] = ["select", "complete", "instance-hold"];
const SHORTHAND: readonly string[] = ["select", "select-receipt", "select-floor"];
const CAP_KEYS = ["field", "capability_field", "mismatches", "missing"] as const;
const CAP_ENDED: readonly string[] = ["ok", "rework"];
const POS_INT = pythonRegex(String.raw`^[1-9][0-9]*\Z`);

export type SelectTailContext = {
  item?: Item | undefined;
  tip?: string | undefined;
  observedRuns?: readonly string[] | undefined;
  linkedIssues?: readonly string[] | undefined;
  hasCooldown?: boolean | undefined;
  attempt?: number | undefined;
  /** A pool sets `max_concurrent`: any selection or its end can fill or free a slot. */
  capped?: boolean | undefined;
  /** Of the gate inputs, for a recording that may find a gate left pending under the lock. */
  digest?: string | undefined;
};
export type SelectTailTarget = SelectTailContext & {
  repo: string;
  rawRepo?: string | undefined;
  ref: string;
  assets: YamlMap;
  runIds: readonly string[];
};

const nonEmpty = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null;

function isPureShorthand(ref: unknown, id: unknown): boolean {
  if (typeof ref !== "string" || typeof id !== "object" || id === null || Array.isArray(id))
    return false;
  const o = new Map<string, unknown>(Object.entries(id));
  const d = o.get("item_id");
  const ok = typeof d === "string" && ref === `#${d}` && POS_INT.test(d) && o.size === 5;
  return (
    ok &&
    o.get("version") === 1 &&
    o.get("kind") === "unverified" &&
    o.get("item_kind") === "unknown" &&
    o.get("claim") === ""
  );
}

/** Isolated F4 predicate: select-only invalidation for cooldown-clearing `complete` rows and
 * capability-evidence `failure`/`friction`/`dispatch-check` rows. */
function selectOutcomeInvalidates(row: TailRow, hasCooldown?: boolean): boolean {
  const ev = row.event;
  if (ev === "complete")
    return (
      hasCooldown === true && typeof row.outcome === "string" && CAP_ENDED.includes(row.outcome)
    );
  if (ev === "failure" || ev === "friction") return CAP_KEYS.some((k) => Object.hasOwn(row, k));
  return ev === "dispatch-check" && (nonEmpty(row.mismatches) || nonEmpty(row.missing));
}

/** A receipt may store the forge ref as a ledger slug. Require its identity to witness the slug. */
function receiptRef(row: TailRow): TailRow {
  if (row.event !== "select-receipt" && row.event !== "select-floor" && row.event !== "select")
    return row;
  const raw = row.ref_identity;
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return row;
  const id = raw as TailRow;
  if (
    id.version !== 1 ||
    (id.kind !== "pr" && id.kind !== "issue") ||
    typeof id.authority !== "string" ||
    typeof id.repo_path !== "string" ||
    typeof id.item_id !== "string" ||
    !POS_INT.test(id.item_id)
  )
    return row;
  const ref = `${id.authority}/${id.repo_path}#${id.item_id}`;
  return cleanRef(ref) === row.ref ? { ...row, ref } : row;
}

export function selectInvalidates(t: SelectTailTarget): TailInvalidates {
  // The readers cannot classify an appended row against a non-numeric claim yet.
  if (t.item?.claimItem !== undefined) return () => true;
  const targetRepos = [...new Set([t.repo, t.rawRepo ?? ""].filter((r) => r !== ""))];
  if (targetRepos.length === 0) return () => true;
  const base = createInvalidates({
    targetRepos,
    aliases: repoAliases(t.assets),
    targetRefs: [t.ref],
    ...(t.linkedIssues !== undefined && t.linkedIssues.length > 0
      ? { linkedIssues: t.linkedIssues }
      : {}),
    targetNums: t.item?.number === undefined ? [] : [t.item.number],
    targetRunIds: t.runIds,
    repoTransfers: preference(t.assets, "review.repo_transfers"),
    legacyItemRefs: preference(t.assets, "review.legacy_item_refs"),
  });
  return (row: TailRow): boolean => {
    const clean =
      typeof row.event === "string" &&
      SHORTHAND.includes(row.event) &&
      isPureShorthand(row.ref, row.ref_identity);
    return (
      (t.capped === true && SLOT_EVENTS.includes(row.event)) ||
      base(clean ? { ...row, ref_identity: undefined } : receiptRef(row)) ||
      selectOutcomeInvalidates(row, t.hasCooldown) ||
      (t.tip !== undefined &&
        (row.event === "implementation" || row.event === "review-round") &&
        typeof row.base === "string" &&
        row.base.trim().toLowerCase() === t.tip)
    );
  };
}
