import { strip } from "../../core/yaml.ts";
import { ledgerLines } from "../ledger/reader.ts";
import { reviewJson } from "../review/ledger-read.ts";
import * as rh from "../review/node-round-helpers.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { mergeHistory, precheckMergeRange } from "./merge-admission.ts";
import * as nf from "./node-facts.ts";
import * as nr from "./node-reviews.ts";
export { precheckMergeGit } from "./merge-admission.ts";
interface PriorRowView {
  get(key: string): unknown;
  has(key: string): boolean;
}

const PRIOR_LAND_EVENTS: ReadonlySet<string> = new Set([
  "review-cap",
  "scope",
  "implementation",
  "select",
  "review-round",
]);
const PRIOR_LAND_EVENTS_WITH_CORRECTION: ReadonlySet<string> = new Set([
  "identity-correction",
  ...PRIOR_LAND_EVENTS,
]);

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

function safeCompactValue(value: unknown, depth: number): boolean {
  if (typeof value === "number")
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (value === null || typeof value !== "object") return true;
  if (depth >= 64) return false;
  if (Array.isArray(value)) {
    for (const item of value) if (!safeCompactValue(item, depth + 1)) return false;
    return true;
  }
  for (const child of Object.values(value)) if (!safeCompactValue(child, depth + 1)) return false;
  return true;
}

function plainRowView(obj: Readonly<Record<string, unknown>>): PriorRowView {
  return {
    get: (key) => (Object.hasOwn(obj, key) ? obj[key] : undefined),
    has: (key) => Object.hasOwn(obj, key),
  };
}

function decodeSlowPriorRow(text: string, events: ReadonlySet<string>): PriorRowView | undefined {
  if (strip(text) === "") return undefined;
  let value: f.PyJson;
  try {
    value = f.pyJsonLoads(text, false);
  } catch (error) {
    if (error instanceof f.JsonDecodeError) return undefined;
    throw error;
  }
  if (!f.isDict(value)) return undefined;
  reviewJson(text);
  const event = value.get("event");
  return typeof event === "string" && events.has(event) ? value : undefined;
}

function decodePriorRow(text: string, events: ReadonlySet<string>): PriorRowView | undefined {
  if (text.startsWith("{")) {
    try {
      const parsed: unknown = JSON.parse(text);
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed) &&
        safeCompactValue(parsed, 0) &&
        JSON.stringify(parsed) === text
      ) {
        const obj = parsed as Record<string, unknown>;
        const event = Object.hasOwn(obj, "event") ? obj["event"] : undefined;
        return typeof event === "string" && events.has(event) ? plainRowView(obj) : undefined;
      }
    } catch {
      return decodeSlowPriorRow(text, events);
    }
  }
  return decodeSlowPriorRow(text, events);
}

function priorReviewDeferReason(
  raw: PriorRowView,
  ref: string,
  base: string | undefined,
  head: string | undefined,
  mergeRun: unknown,
): string | undefined {
  const rowRef = raw.get("ref");
  const rowBase = raw.get("base");
  if (rowRef !== ref || !rh.isStr(rowBase) || raw.get("dirty") !== false)
    return "alt-unbound-dirty";
  const exact = rowBase === base && raw.get("head") === head;
  for (const field of nr.fieldsForReview(raw.get("run_id"), raw.get("scope"), mergeRun, exact))
    if (raw.has(field)) return "review " + field;
  const cross =
    rowBase !== base ||
    raw.get("head") !== head ||
    rh.isStr(raw.get("delta_from")) ||
    raw.has("resolves");
  if (cross && !rh.isStr(raw.get("run_id"))) return "cross-range";
  return undefined;
}

function priorRowDeferReason(
  raw: PriorRowView,
  ctx: {
    readonly ref: string;
    readonly targetKey: string | null;
    readonly targetNum: string | null;
    readonly parsedRef: ReturnType<typeof ld.parseForgeItem>;
    readonly base: string | undefined;
    readonly head: string | undefined;
    readonly checkCorrection: boolean;
    readonly mergeRun: unknown;
    readonly history: ReturnType<typeof mergeHistory>;
  },
): string | undefined {
  const event = raw.get("event");
  if (event === "identity-correction" && ctx.checkCorrection) return "identity-correction";
  const rowRef = raw.get("ref");
  if (!sameLandRef(rowRef, ctx.ref, ctx.targetKey, ctx.targetNum)) return undefined;
  if (ctx.history && !ctx.history.accept(raw)) return "review scope";
  if (event === "review-cap" && rowRef !== ctx.ref) return "review-cap label";
  if (event === "scope") return "scope event";
  if (
    (event === "implementation" || event === "select") &&
    (ctx.parsedRef === undefined || rowRef !== ctx.ref)
  )
    return "scope event";
  if (event === "review-round")
    return priorReviewDeferReason(raw, ctx.ref, ctx.base, ctx.head, ctx.mergeRun);
  return undefined;
}

function precheckPriorLedgerRows(
  path: string,
  ref: string,
  record: Readonly<Record<string, unknown>>,
  mergeRun: unknown,
  history: ReturnType<typeof mergeHistory>,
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
    history,
    mergeRun,
  };
  const events = checkCorrection ? PRIOR_LAND_EVENTS_WITH_CORRECTION : PRIOR_LAND_EVENTS;
  let deferWhy: string | undefined;
  try {
    for (const { text } of ledgerLines(path, { stable: true })) {
      const row = decodePriorRow(text, events);
      if (row !== undefined) deferWhy ??= priorRowDeferReason(row, ctx);
    }
  } catch {
    if (history) rh.defer("review scope");
    return;
  }
  if (history && !history.complete()) rh.defer("review scope");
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
  const signal = rh.preference(assets, "review.signal");
  if (typeof a.merge_from === "string" && signal !== undefined && signal !== "none")
    rh.defer("review scope");
  precheckMergeRange(a, repoDir, opts.env);
  const mergeRun = typeof a.merge_from === "string" ? a.run_id : undefined;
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
  precheckPriorLedgerRows(path, ref, record, mergeRun, mergeHistory(a, record));
}
