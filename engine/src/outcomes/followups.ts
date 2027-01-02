// The `followup due:` lines and the stale count `select` prints: `due_followups`, `_due_lines` and
// `_expired_followup` of orch_followups.py. Emergency approvals and an undated entry, which Python
// stamps on the assets, raise Defer.
import { refuseInput } from "../commands/shared/result.ts";
import { isWholeDecimal, preference, type YamlMap, type YamlValue } from "../core/entry.ts";
import { truthy, type Catalog } from "../reviewer-selection/catalog.ts";
import { checkView } from "../reviewer-selection/exposed.ts";
import { parseTime, type Now } from "../reviewer-selection/quota.ts";
import { resolver } from "../reviewer-selection/resolve.ts";
import { Defer } from "../reviewer-selection/text.ts";
import { stampOf } from "./dates.ts";
import { fieldText } from "./need-match.ts";
import { poolNeed, usableThrough, type GrantAccess } from "./need-offer.ts";

const CAP = 10;
/** `_nonnegative_int` bounds a day count for `timedelta`. */
const MOST_DAYS = 2 ** 31 - 1;
const DAY_MICROS = 86_400 * 1_000_000;

function defer(what: string): never {
  throw new Defer(`follow-ups: ${what}`);
}

export function nonIterableFollowups(value: YamlValue | undefined): boolean {
  return (typeof value === "number" || typeof value === "boolean") && truthy(value);
}

export function followupEntries(assets: YamlMap): YamlMap[] {
  const list = assets.get("followups");
  // Python iterates strings and mappings, then ignores their non-mapping elements.
  if (nonIterableFollowups(list))
    return refuseInput(
      "followups is not iterable",
      "make followups a list in assets.yaml and rerun",
    );
  return Array.isArray(list) ? list.filter((entry): entry is YamlMap => entry instanceof Map) : [];
}

/** `_expired_followup`: older than `followups.expire_after_days` by its newest date. */
export function expired(entry: YamlMap, assets: YamlMap, now: Now, stampUndated = true): boolean {
  const own = preference(assets, "followups.expire_after_days");
  const policy = preference(assets, "followups");
  const decimal = policy instanceof Map && isWholeDecimal(policy, "expire_after_days");
  const whole =
    !decimal && typeof own === "number" && Number.isInteger(own) && own >= 0 && own <= MOST_DAYS;
  const days = whole ? own : 7;
  let stamp: number | undefined;
  for (const key of ["recorded_at", "after", "seen_at"]) {
    const at = stampOf(entry.get(key), isWholeDecimal(entry, key));
    if (at !== undefined && (stamp === undefined || at > stamp)) stamp = at;
  }
  if (stamp === undefined)
    return stampUndated ? defer("an undated entry, which Python stamps") : false;
  return days > 0 && now.ms * 1000 - stamp > days * DAY_MICROS;
}

/** `_resume_not_yet`: a `resume` entry waits for `after`, unless it waits on an exhausted pool. */
export function notYet(entry: YamlMap, now: Now): boolean {
  const after = entry.get("after");
  if (entry.get("kind") !== "resume" || !truthy(after) || entry.get("on_recovery") === true)
    return false;
  const at = parseTime(after, now);
  return at !== undefined && at > now.ms;
}

/** `_capped`: the first ten, then how many were cut. */
const capped = (items: readonly string[]): string[] =>
  items.length <= CAP
    ? [...items]
    : [...items.slice(0, CAP), `… ${items.length - CAP} more (rerun with --full)`];

export type Due = {
  /** The entries that are due; the caller holds back those of a paused plan. */
  entries: readonly YamlMap[];
  lines: (held?: ReadonlySet<YamlMap>) => string[];
};

/** `due_followups` for the offers, and `_due_lines` without `--full`. */
export function dueFollowups(
  catalog: Catalog,
  assets: YamlMap,
  available: readonly string[],
  now: Now,
  access?: GrantAccess,
  poolId?: (provider: string) => string,
): Due {
  checkView(assets);
  const approvals = preference(assets, "approved_emergency");
  if (!access && Array.isArray(approvals) && approvals.length > 0) defer("emergency approvals");
  const scan = { catalog, assets, now, access, poolId, resolve: resolver(catalog) };
  const due: { entry: YamlMap; usable: string }[] = [];
  for (const entry of available.length === 0 ? [] : followupEntries(assets)) {
    if (expired(entry, assets, now) || notYet(entry, now)) continue;
    const need = entry.get("needs");
    if (!truthy(need)) continue;
    const text = poolNeed(fieldText(entry, "needs"), poolId);
    const failOnLow = entry.get("fail_on_low") === true;
    const labels = available.map((pair) => usableThrough(scan, pair, text, failOnLow));
    const usable = [...new Set(labels.filter((label) => label !== undefined))];
    if (usable.length > 0) due.push({ entry, usable: usable.join(", ") });
  }
  return {
    entries: due.map(({ entry }) => entry),
    lines: (held) => {
      const groups = new Map<string, { head: string; refs: string[] }>();
      for (const { entry, usable } of due) {
        if (held?.has(entry) === true) continue;
        const rawKind = entry.get("kind");
        if (rawKind instanceof Map || Array.isArray(rawKind)) defer("unhashable follow-up kind");
        if (
          typeof rawKind === "number" &&
          Number.isInteger(rawKind) &&
          !Number.isSafeInteger(rawKind)
        )
          defer("unsafe integer follow-up kind");
        const kind = entry.has("kind") ? fieldText(entry, "kind") : "review";
        const ref = entry.has("ref") ? fieldText(entry, "ref") : "";
        const kindKey = typeof rawKind === "boolean" ? Number(rawKind) : rawKind;
        const key = JSON.stringify([entry.has("kind") ? kindKey : "review", usable]);
        const group = groups.get(key) ?? { head: `[${kind}] via ${usable}`, refs: [] };
        group.refs.push(ref);
        groups.set(key, group);
      }
      return capped(
        [...groups.values()].map(
          ({ head, refs }) => `followup due: ${head}: ${capped(refs).join(", ")}`,
        ),
      );
    },
  };
}

/** The `stale follow-up(s)` note; undefined when none is stale. */
export function staleNote(assets: YamlMap, now: Now, stampUndated = true): string | undefined {
  const stale = followupEntries(assets).filter((entry) =>
    expired(entry, assets, now, stampUndated),
  ).length;
  return stale > 0 ? `note: ${stale} stale follow-up(s); run orch.py followups --stale` : undefined;
}
