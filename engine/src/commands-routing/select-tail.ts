// Fail-closed tail-guard predicate for reviewer `select`: wraps `tail-guard.ts` with `selectHold`
// checks and the isolated F4 select-only outcome/capability predicate.
import { repoAliases } from "../commands/landing/identity.ts";
import {
  ALWAYS_IRRELEVANT_EVENTS,
  createInvalidates,
  type TailInvalidates,
  type TailRow,
} from "../commands/review/tail-guard.ts";
import { decodedRun, runKey } from "../commands/shared/run-id.ts";
import { preference, type YamlMap } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";
import type { Item } from "./select-subject.ts";

const SHORTHAND: ReadonlySet<string> = new Set(["select", "select-receipt", "select-floor"]);
const PARENTS = ["parent_row_id", "amendment_of", "amends", "parent_digest"] as const;
const CAP_KEYS = ["field", "capability_field", "mismatches", "missing"] as const;
const CAP_ENDED: ReadonlySet<unknown> = new Set(["ok", "rework"]);
const POS_INT = pythonRegex(String.raw`^[1-9][0-9]*\Z`);

type ActiveCooldowns = { providers: ReadonlySet<string>; models: ReadonlySet<string> };
export type SelectTailContext = {
  item?: Item | undefined;
  tip?: string | undefined;
  observedRuns?: readonly string[] | undefined;
  linkedIssues?: readonly string[] | undefined;
  cooldowns?: ActiveCooldowns | undefined;
  attempt?: number | undefined;
};
export type SelectTailTarget = SelectTailContext & {
  repo: string;
  rawRepo?: string | undefined;
  ref: string;
  assets: YamlMap;
  runIds: readonly string[];
};

const present = (v: unknown): boolean =>
  typeof v === "string" ? v.trim() !== "" : v !== undefined && v !== null && v !== false;
const nonEmpty = (v: unknown): boolean =>
  Array.isArray(v) ? v.length > 0 : v !== undefined && v !== null;
const configured = (v: unknown): boolean =>
  v instanceof Map
    ? v.size > 0
    : Array.isArray(v)
      ? v.length > 0
      : present(v) && (typeof v !== "object" || Object.keys(v as object).length > 0);
const rowStrings = (v: unknown): string[] =>
  typeof v === "string"
    ? [v]
    : typeof v === "object" && v !== null
      ? Object.values(v).flatMap(rowStrings)
      : [];

function isPureShorthand(ref: unknown, id: unknown): boolean {
  if (typeof ref !== "string" || typeof id !== "object" || id === null || Array.isArray(id))
    return false;
  const o = id as Record<string, unknown>;
  const d = typeof o.item_id === "string" ? o.item_id : "";
  const ok = ref === `#${d}` && POS_INT.test(d) && o.version === 1 && o.kind === "unverified";
  return ok && o.item_kind === "unknown" && o.claim === "" && Object.keys(o).length === 5;
}

const runForms = (raw: string): string[] => {
  const s = raw.trim();
  const k = s === "" ? undefined : runKey(s);
  return s === "" ? [] : k === undefined ? [s] : [s, k, decodedRun(k)];
};
const hitRun = (v: unknown, runs: ReadonlySet<string>): boolean =>
  v !== undefined && v !== null && (typeof v !== "string" || runForms(v).some((f) => runs.has(f)));

function namesPaused(row: TailRow, cd: ActiveCooldowns): boolean {
  const { provider, model } = row;
  if (typeof provider !== "string" || typeof model !== "string") return false;
  if (!cd.providers.has(provider.trim().toLowerCase())) return false;
  const head = model.includes(":") ? model.slice(model.indexOf(":") + 1) : model;
  return head
    .split("/")
    .some((_, i, p) => cd.models.has(p.slice(i).join("/").trim().toLowerCase()));
}

/** Isolated F4 predicate: select-only invalidation for cooldown-clearing `complete` rows and
 * capability-evidence `failure`/`friction`/`dispatch-check` rows. */
function selectOutcomeInvalidates(row: TailRow, cd?: ActiveCooldowns): boolean {
  const ev = row.event;
  if (ev === "complete")
    return cd !== undefined && CAP_ENDED.has(row.outcome) && namesPaused(row, cd);
  if (ev === "failure" || ev === "friction") return CAP_KEYS.some((k) => Object.hasOwn(row, k));
  return ev === "dispatch-check" && (nonEmpty(row.mismatches) || nonEmpty(row.missing));
}

function selectSpecificInvalidates(row: TailRow, t: SelectTailTarget, runs: ReadonlySet<string>) {
  const ev = row.event;
  if (typeof ev !== "string" || ALWAYS_IRRELEVANT_EVENTS.has(ev)) return false;
  if (PARENTS.some((k) => present(row[k])) || Boolean(row.parent_conflict)) return true;
  if (hitRun(row.review_run, runs)) return true;
  const res = row.resolves;
  if (
    res !== undefined &&
    res !== null &&
    (!Array.isArray(res) || res.some((r) => hitRun(r, runs)))
  )
    return true;
  if (t.tip !== undefined && ev === "implementation" && row.base === t.tip) return true;
  const labels = [...rowStrings(row.ref), ...rowStrings(row.ref_identity)];
  const low = t.ref.toLowerCase();
  return (
    labels.some((l) => l.includes("%")) ||
    (t.item === undefined
      ? labels.some((l) => l !== "" && l.toLowerCase().includes(low))
      : labels.some(t.item.names) ||
        (t.item.number === undefined &&
          labels.some((l) => l !== "" && low.includes(l.toLowerCase()))))
  );
}

export function selectInvalidates(t: SelectTailTarget): TailInvalidates {
  const targetRepos = [...new Set([t.repo, t.rawRepo ?? ""].filter((r) => r !== ""))];
  if (targetRepos.length === 0) return () => true;
  const repoTransfers = [
    preference(t.assets, "review.repo_transfers"),
    preference(t.assets, "review.legacy_item_refs"),
  ].find(configured);
  const runs = new Set(t.runIds.flatMap(runForms));
  const base = createInvalidates({
    targetRepos,
    aliases: repoAliases(t.assets),
    targetRefs: [t.ref],
    ...(t.linkedIssues !== undefined && t.linkedIssues.length > 0
      ? { linkedIssues: t.linkedIssues }
      : {}),
    targetNums: t.item?.number === undefined ? [] : [t.item.number],
    targetRunIds: t.runIds,
    repoTransfers,
  });
  return (row: TailRow): boolean => {
    const clean =
      typeof row.event === "string" &&
      SHORTHAND.has(row.event) &&
      isPureShorthand(row.ref, row.ref_identity);
    return (
      base(clean ? { ...row, ref_identity: undefined } : row) ||
      selectOutcomeInvalidates(row, t.cooldowns) ||
      selectSpecificInvalidates(row, t, runs)
    );
  };
}
