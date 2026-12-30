import { dirname, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { AssetsView } from "../../host/types.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { blake2b8Hex } from "./blake2b8.ts";
import { reviewAdvisories } from "./board-advisories.ts";
import {
  DEFAULT_LIMIT,
  isBoardLanguage,
  OPTIONAL_BOARD_FIELDS,
  readJsonOptions,
  type BoardJsonOptions,
} from "./board-json-args.ts";
import {
  BoardFloatError,
  boardItem,
  boardJsonOutput,
  decisionHistory,
  PyFloat,
} from "./board-json-output.ts";
import type { BoardProjection, BoardStatus } from "./board-view.ts";
import { plansEntries, safePath, type BoardEnv } from "./sandbox.ts";

export { checkJsonRawArgs, hasJsonOnlyFlag } from "./board-json-args.ts";

const OMIT_HINT = "rerun with --fields or a larger --limit for omitted data";
const STALE_CURSOR = "the board cursor is stale; restart board pagination without --cursor";

type Envelope = {
  schema: 1;
  ok: boolean;
  decision: { kind: string; code: number; summary: string; next: string | null };
  warnings: string[];
  data: Record<string, unknown>;
  truncated: boolean;
  next_cursor: string | null;
};

type PlanEntry = { slug: string; encode: () => string };

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

function makeEnvelope(
  data: Record<string, unknown>,
  decision: string,
  warnings: string[],
  truncated = false,
  nextCursor: string | null = null,
  code = 0,
): Envelope {
  const split = decision.indexOf(": ");
  const prefix = split < 0 ? "" : decision.slice(0, split);
  const recognized = ["action", "error", "ok"].includes(prefix);
  const kind = recognized ? prefix : code === 0 ? "ok" : "error";
  const summary = recognized ? decision.slice(split + 2) : decision;
  const actionMarker = "; action: ";
  const actionAt = kind === "error" ? summary.indexOf(actionMarker) : -1;
  const next =
    kind === "action" ? summary : actionAt < 0 ? "" : summary.slice(actionAt + actionMarker.length);
  return {
    schema: 1,
    ok: code === 0,
    decision: { kind, code, summary, next: next || null },
    warnings,
    data,
    truncated,
    next_cursor: nextCursor,
  };
}

function omitData(
  data: Record<string, unknown>,
  decision: string,
  budget: number,
  code = 0,
): Envelope {
  // Measure with truncated: false to match Python orch_json._omit_data.
  const withWarning = makeEnvelope(data, decision, [OMIT_HINT], false, null, code);
  if (byteLength(JSON.stringify(withWarning) + "\n") <= budget) {
    withWarning.truncated = true;
    return withWarning;
  }
  return makeEnvelope(data, `action: ${OMIT_HINT}`, [], true, null, code);
}

/** Wrap the plain command-level refusals the same way as orch_json.command_output. */
export function boardJsonRefusal(
  result: SelectionResult,
  flags: ReadonlyMap<string, string | true>,
): SelectionResult {
  if (result.kind !== "handled" || result.exitCode === 0 || result.stdout.startsWith("{"))
    return result;
  const lines = result.stdout.split("\n");
  if (lines.at(-1) === "") lines.pop();
  const decision =
    lines.findLast((line) =>
      ["action: ", "error: ", "ok: "].some((prefix) => line.startsWith(prefix)),
    ) ?? "";
  const { limit } = readJsonOptions(flags);
  const code = result.exitCode;
  const envelope = makeEnvelope(
    {},
    decision,
    lines.filter((line) => line !== decision),
    false,
    null,
    code,
  );
  const encoded = JSON.stringify(envelope) + "\n";
  const stdout =
    byteLength(encoded) <= limit
      ? encoded
      : JSON.stringify(omitData({}, decision, limit, code)) + "\n";
  return { kind: "handled", exitCode: code, stdout, stderr: result.stderr };
}

function projectFields(
  data: Record<string, unknown>,
  fields: readonly string[] | undefined,
  warnings: string[],
): Record<string, unknown> {
  if (fields === undefined) return data;
  const unknown = fields
    .filter((name) => !Object.hasOwn(data, name) && !OPTIONAL_BOARD_FIELDS.includes(name))
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  if (unknown.length > 0) warnings.push(`remove unknown --fields names: ${unknown.join(", ")}`);
  const kept = new Set(fields);
  const projected: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(data)) {
    if (kept.has(key)) projected[key] = value;
  }
  return projected;
}

/** `orch_json.board_output` for the parsed budget, cursor, and field projection. */
function page(
  data: Data,
  decision: string,
  warnings: string[],
  plans: readonly PlanEntry[],
  close: string[],
  opts: BoardJsonOptions = { limit: DEFAULT_LIMIT, cursor: undefined, fields: undefined },
) {
  const notes = [...warnings];
  const rawData: Record<string, unknown> = {
    ...data,
    ...(close.length === 0 ? {} : { close_due: close }),
    plans: [],
  };
  const projected = projectFields(rawData, opts.fields, notes);
  const hasPlansKey = Object.hasOwn(projected, "plans");
  const pagePlans = hasPlansKey ? plans : [];
  const signature = blake2b8Hex(JSON.stringify(pagePlans.map((plan) => plan.slug)) + "\n");
  const offset = opts.cursor?.offset ?? 0;
  if (opts.cursor !== undefined && (opts.cursor.sig !== signature || offset >= pagePlans.length)) {
    const stale = makeEnvelope({}, `action: ${STALE_CURSOR}`, [], false, null, 1);
    return handled(1, [JSON.stringify(stale)]);
  }
  let env = makeEnvelope(projected, decision, notes);
  const metadataBudget = pagePlans.length > 0 ? Math.floor(opts.limit / 2) : opts.limit;
  if (byteLength(JSON.stringify(env) + "\n") > metadataBudget) {
    env = omitData(hasPlansKey ? { plans: [] } : {}, decision, metadataBudget);
  }
  if (pagePlans.length === 0) return handled(0, [JSON.stringify(env)]);
  return renderPlanPage(env, pagePlans, offset, opts.limit, signature);
}

function renderPlanPage(
  env: Envelope,
  plans: readonly PlanEntry[],
  offset: number,
  limit: number,
  signature: string,
) {
  let truncated = env.truncated;
  env.truncated = true;
  env.next_cursor = `p${plans.length}-${signature}`;
  const head = JSON.stringify(env);
  const marker = '"plans":[]';
  const splitAt = head.lastIndexOf(marker);
  const prefix = head.slice(0, splitAt + '"plans":['.length);
  const suffix = head.slice(splitAt + marker.length - 1);
  let size = byteLength(head) + 1;
  const rows: string[] = [];
  for (let index = offset; index < plans.length; index++) {
    const plan = plans[index];
    if (plan === undefined) break;
    let row = plan.encode();
    let rowSize = byteLength(row) + (rows.length > 0 ? 1 : 0);
    if (size + rowSize > limit) {
      if (rows.length > 0) break;
      row = JSON.stringify({ plan: plan.slug, omitted: true });
      rowSize = byteLength(row);
      truncated = true;
    }
    if (size + rowSize > limit) {
      const error = makeEnvelope(
        {},
        "action: use a larger board --limit to fit the plan identifier",
        [],
        false,
        null,
        1,
      );
      return handled(1, [JSON.stringify(error)]);
    }
    rows.push(row);
    size += rowSize;
  }
  const end = offset + rows.length;
  const hasMore = end < plans.length;
  const nextCursor = hasMore ? `"p${end}-${signature}"` : "null";
  const tail = suffix
    .replace('"truncated":true', `"truncated":${String(truncated || hasMore)}`)
    .replace(`"next_cursor":"p${plans.length}-${signature}"`, `"next_cursor":${nextCursor}`);
  return handled(0, [prefix + rows.join(",") + tail]);
}

type Data = {
  plans_dir: string;
  skipped: number;
  unreadable: string[];
  needs_owner: number;
  stale_plans: string[];
  language: string;
  stalled_conversations: NonNullable<BoardProjection["stalledConversations"]>;
  backlog?: readonly string[];
};

/** The page's language; a forge cache, which adds to the page, defers. */
export function boardPageLanguage(env: BoardEnv, assets: AssetsView | undefined): string {
  const dir = dirname(resolve(env.cwd, env.assetsPath));
  const files = plansEntries(dir) ?? [];
  if (files.includes(".forge-states.json")) deferNow("forge cache needs Python");
  const language = assets === undefined ? undefined : preference(assets.raw, "board.language");
  return typeof language === "string" && isBoardLanguage(language) ? language : "en";
}

export function withBoardJsonErrors(run: () => SelectionResult): SelectionResult {
  try {
    return run();
  } catch (error) {
    if (!(error instanceof BoardFloatError)) throw error;
    const failure = makeEnvelope({}, `action: ${error.message}`, [], false, null, 1);
    return handled(1, [JSON.stringify(failure)]);
  }
}

function preflightItem(
  json: boolean,
  view: Pick<BoardStatus, "plan">,
  row: BoardStatus["rows"][number],
): void {
  const held = view.plan.held.has(row.id);
  const hold = held ? view.plan.holds[0] : undefined;
  if (held && (view.plan.holds.length !== 1 || hold === undefined))
    deferNow("board JSON item hold scope needs Python");
  const history = decisionHistory(row);
  if (json && history.length > 0) boardJsonOutput(history);
}

/** Validate every exported row on the read-only snapshot, before reconciliation,
 * nudge claims or owner delivery can acquire locks or persist state. */
export function preflightBoardItems(
  plans: readonly BoardStatus["plan"][],
  json: boolean,
  mine?: string,
): void {
  for (const plan of plans) {
    if (!plan.span || plan.closed || (mine !== undefined && plan.owner !== mine)) continue;
    for (const row of plan.rows ?? []) preflightItem(json, { plan }, row);
  }
}

function planJson(view: BoardStatus, asked: BoardProjection["asked"]): string {
  const { plan } = view;
  const updated = new Date(Math.floor(plan.mtime) * 1000).toISOString();
  const year = Number(updated.slice(0, 4));
  if (updated.length !== 24 || year < 1 || year > 9999 || view.age >= 1e16)
    deferNow("board JSON timestamp needs Python");
  return boardJsonOutput({
    plan: plan.slug,
    has_items: plan.rows !== undefined,
    last_updated_at: updated.slice(0, 19) + "+00:00",
    age_hours: new PyFloat(view.age),
    stale: view.stale,
    lag_count: 0,
    owning_thread: plan.owner,
    forge_incomplete: false,
    nudge: null,
    ...(plan.holds.length === 0 ? {} : { holds: plan.holds }),
    items: view.rows.map((row) => boardItem(view, row, asked.get(row))),
    threads: [],
  });
}

export function boardPage(
  env: BoardEnv,
  parsed: { flags: ReadonlyMap<string, string | true> },
  pdir: string,
  language: string,
  projection: BoardProjection,
): SelectionResult {
  const {
    views,
    skipped,
    needsOwner,
    asked,
    close,
    decision,
    advisory,
    backlog,
    stalledConversations,
    extraNotes,
  } = projection;
  const plans = parsed.flags.has("--exceptions")
    ? views.filter(
        (view) =>
          view.stale ||
          view.plan.holds.length > 0 ||
          view.plan.rows === undefined ||
          close.includes(view.plan.slug) ||
          view.rows.some((row) => row.readiness === "blocked"),
      )
    : views;
  const data: Data = {
    plans_dir: safePath(env, pdir),
    skipped,
    unreadable: [],
    needs_owner: needsOwner,
    stale_plans: views.filter((view) => view.stale).map((view) => view.plan.slug),
    language,
    stalled_conversations: stalledConversations ?? [],
    ...(backlog.length === 0 ? {} : { backlog }),
  };
  return page(
    data,
    decision,
    [
      ...(extraNotes ?? []),
      ...(advisory === undefined ? [] : [advisory]),
      // Python reads them for the repositories of the listed plans, so none without a plan.
      ...(views.length === 0 ? [] : reviewAdvisories(env, parsed.flags.get("--assets"))),
    ],
    plans.map((view) => ({ slug: view.plan.slug, encode: () => planJson(view, asked) })),
    close,
    readJsonOptions(parsed.flags),
  );
}

export function emptyPage(
  env: BoardEnv,
  parsed: { flags: ReadonlyMap<string, string | true> },
  pdir: string,
  language: string,
  advisory: string | undefined,
  decision: string,
  backlog: readonly string[],
): SelectionResult {
  return boardPage(env, parsed, pdir, language, {
    views: [],
    skipped: 0,
    needsOwner: 0,
    asked: new Map(),
    close: [],
    decision,
    advisory,
    backlog,
  });
}
