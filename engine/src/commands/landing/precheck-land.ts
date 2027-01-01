import { reviewEntries, type Entry } from "../review/ledger-read.ts";
import * as rh from "../review/node-round-helpers.ts";
import * as ld from "./entry.ts";
import * as nf from "./node-facts.ts";
import * as nr from "./node-reviews.ts";

type LedgerEntryMap = Entry[1];

const PRIOR_LAND_EVENTS: readonly string[] = [
  "review-cap",
  "scope",
  "implementation",
  "select",
  "review-round",
];
const PRIOR_LAND_EVENTS_WITH_CORRECTION: readonly string[] = [
  "identity-correction",
  ...PRIOR_LAND_EVENTS,
];

function sameLandRef(
  rawRef: unknown,
  ref: string,
  targetKey: string | null,
  targetNum: string | null,
) {
  if (typeof rawRef !== "string") return false;
  if (rawRef === ref || (targetKey !== null && nr.ledgerRefKey(rawRef) === targetKey)) return true;
  return targetNum !== null && ld.prNum(rawRef) === targetNum;
}

function priorReviewDeferReason(
  raw: LedgerEntryMap,
  ref: string,
  base: string | undefined,
  head: string | undefined,
): string | undefined {
  const rowRef = raw.get("ref");
  const rowBase = raw.get("base");
  if (rowRef !== ref || !rh.isStr(rowBase) || raw.get("dirty") !== false)
    return "alt-unbound-dirty";
  for (const field of nr.deferredFields) if (raw.has(field)) return "review " + field;
  const cross =
    rowBase !== base ||
    raw.get("head") !== head ||
    rh.isStr(raw.get("delta_from")) ||
    raw.has("resolves");
  if (cross && !rh.isStr(raw.get("run_id"))) return "cross-range";
  return undefined;
}

function priorRowDeferReason(
  raw: LedgerEntryMap,
  ctx: {
    readonly ref: string;
    readonly targetKey: string | null;
    readonly targetNum: string | null;
    readonly parsedRef: ReturnType<typeof ld.parseForgeItem>;
    readonly base: string | undefined;
    readonly head: string | undefined;
    readonly checkCorrection: boolean;
  },
): string | undefined {
  const event = raw.get("event");
  if (event === "identity-correction" && ctx.checkCorrection) return "identity-correction";
  const rowRef = raw.get("ref");
  if (!sameLandRef(rowRef, ctx.ref, ctx.targetKey, ctx.targetNum)) return undefined;
  if (event === "review-cap" && rowRef !== ctx.ref) return "review-cap label";
  if (event === "scope") return "scope event";
  if (
    (event === "implementation" || event === "select") &&
    (ctx.parsedRef === undefined || rowRef !== ctx.ref)
  )
    return "scope event";
  if (event === "review-round") return priorReviewDeferReason(raw, ctx.ref, ctx.base, ctx.head);
  return undefined;
}

function precheckPriorLedgerRows(
  path: string,
  ref: string,
  record: Readonly<Record<string, unknown>>,
): void {
  const checkCorrection = !rh.withoutPython();
  const parsedRef = ld.parseForgeItem(ref);
  const ctx = {
    ref,
    targetKey: nr.ledgerRefKey(ref),
    targetNum: ld.prNum(parsedRef?.itemId ?? ref),
    parsedRef,
    base: typeof record.base === "string" ? record.base : undefined,
    head: typeof record.head === "string" ? record.head : undefined,
    checkCorrection,
  };
  const events = checkCorrection ? PRIOR_LAND_EVENTS_WITH_CORRECTION : PRIOR_LAND_EVENTS;
  let deferWhy: string | undefined;
  try {
    for (const [, raw] of reviewEntries(path, { events, strict: false })) {
      deferWhy ??= priorRowDeferReason(raw, ctx);
    }
  } catch {
    return;
  }
  if (deferWhy !== undefined) rh.defer(deferWhy);
}

export function precheckLandBeforeWrite(
  ctx: {
    readonly a: Readonly<Record<string, unknown>>;
    readonly path: string;
    readonly repoDir: string;
    readonly ref: string;
    readonly record: Readonly<Record<string, unknown>>;
    readonly assets: rh.RoundAssets["map"];
  },
  opts: Pick<nf.p9a.NodeLandingEnv, "env">,
): void {
  const { a, path, repoDir, ref, record, assets } = ctx;
  if (a.merge_from !== undefined && a.merge_from !== null) rh.defer("review scope");
  for (const field of nr.deferredFields)
    if (Object.hasOwn(record, field)) rh.defer("review " + field);
  if (rh.isSet(a.rebase_from)) rh.defer("--rebase-from --land");
  if (rh.isSet(a.delta_from) || rh.isStr(record.delta_from)) rh.defer("--delta-from --land");
  if (ld.optStr(a, "current_harness") !== undefined) rh.defer("--harness");
  rh.checkInlineAvailable(ld.optStr(a, "available") ?? "");
  if (rh.preference(assets, "review.chain_plan") === "advisory") rh.defer("chain_plan advisory");
  const rawTarget = ld.optStr(a, "target");
  const parsed = ld.parseForgeItem(ref);
  const target = (
    rawTarget !== undefined && rawTarget !== "" ? rawTarget : parsed ? ld.forgeRef(parsed) : ""
  ).toLowerCase();
  if (target.startsWith("https:-") || target.startsWith("http:-")) rh.defer("flattened target");
  nf.checkGlobalPools(assets, ld.optStr(a, "available"));
  nr.watchInputs(repoDir, [], opts.env, true)();
  precheckPriorLedgerRows(path, ref, record);
}
