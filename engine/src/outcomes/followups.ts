// The `followup due:` lines and the stale count `select` prints: `due_followups`, `_due_lines` and
// `_expired_followup` of orch_followups.py. Emergency approvals and an undated entry, which Python
// stamps on the assets, raise Defer.
import { preference } from "../core/assets.ts";
import type { YamlMap } from "../core/yaml.ts";
import { truthy, type Catalog } from "../reviewer-selection/catalog.ts";
import { checkView } from "../reviewer-selection/exposed.ts";
import { parseTime, type Now } from "../reviewer-selection/quota.ts";
import { resolver } from "../reviewer-selection/resolve.ts";
import { Defer } from "../reviewer-selection/text.ts";
import { textOf } from "./need-match.ts";
import { usableThrough } from "./need-offer.ts";
import { stampOf } from "./rows.ts";

const CAP = 10;
const DAY_MICROS = 86_400 * 1_000_000;

function defer(what: string): never {
  throw new Defer(`follow-ups: ${what}`);
}

function entries(assets: YamlMap): YamlMap[] {
  const list = assets.get("followups");
  if (!truthy(list)) return [];
  if (!Array.isArray(list)) return defer("followups is not a list");
  return list.filter((entry): entry is YamlMap => entry instanceof Map);
}

/** `_expired_followup`: older than `followups.expire_after_days` by its newest date. */
function expired(entry: YamlMap, assets: YamlMap, now: Now): boolean {
  // The assets reader of a ranking refuses decimals, so a number here is a whole one.
  const own = preference(assets, "followups.expire_after_days");
  const days = typeof own === "number" && Number.isInteger(own) && own >= 0 ? own : 7;
  let stamp: number | undefined;
  for (const key of ["recorded_at", "after", "seen_at"]) {
    const at = stampOf(entry.get(key));
    if (at !== undefined && (stamp === undefined || at > stamp)) stamp = at;
  }
  if (stamp === undefined) return defer("an undated entry, which Python stamps");
  return days > 0 && now.ms * 1000 - stamp > days * DAY_MICROS;
}

/** `_resume_not_yet`: a `resume` entry waits for `after`, unless it waits on an exhausted pool. */
function notYet(entry: YamlMap, now: Now): boolean {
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
): Due {
  checkView(assets);
  const approvals = preference(assets, "approved_emergency");
  if (Array.isArray(approvals) && approvals.length > 0) defer("emergency approvals");
  const scan = { catalog, assets, now, resolve: resolver(catalog) };
  const due: { entry: YamlMap; usable: string }[] = [];
  for (const entry of available.length === 0 ? [] : entries(assets)) {
    if (expired(entry, assets, now) || notYet(entry, now)) continue;
    const need = entry.get("needs");
    if (!truthy(need)) continue;
    const text = textOf(need, "a need");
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
        const kind = entry.has("kind") ? textOf(entry.get("kind"), "a kind") : "review";
        const ref = entry.has("ref") ? textOf(entry.get("ref"), "a ref") : "";
        const key = JSON.stringify([kind, usable]);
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
export function staleNote(assets: YamlMap, now: Now): string | undefined {
  const stale = entries(assets).filter((entry) => expired(entry, assets, now)).length;
  return stale > 0 ? `note: ${stale} stale follow-up(s); run orch.py followups --stale` : undefined;
}
