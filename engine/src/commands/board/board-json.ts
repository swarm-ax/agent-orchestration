import { dirname, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { AssetsView } from "../../host/types.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { blake2b8Hex } from "./blake2b8.ts";
import { reviewAdvisories } from "./board-advisories.ts";
import type { Asked } from "./board-answers.ts";
import {
  DEFAULT_LIMIT,
  isBoardLanguage,
  OPTIONAL_BOARD_FIELDS,
  readJsonOptions,
  type BoardJsonOptions,
} from "./board-json-args.ts";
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

type PlanEntry = { slug: string; json: string };

const byteLength = (text: string): number => Buffer.byteLength(text, "utf8");

function makeEnvelope(
  data: Record<string, unknown>,
  decision: string,
  warnings: string[],
  truncated = false,
  nextCursor: string | null = null,
  code = 0,
): Envelope {
  const kind =
    code !== 0
      ? decision.startsWith("action: ")
        ? "action"
        : "error"
      : decision.startsWith("action: ")
        ? "action"
        : "ok";
  const summary =
    decision.startsWith("action: ") || decision.startsWith("ok: ") || decision.startsWith("error: ")
      ? decision.slice(kind.length + 2)
      : decision;
  return {
    schema: 1,
    ok: code === 0,
    decision: { kind, code, summary, next: kind === "action" ? summary : null },
    warnings,
    data,
    truncated,
    next_cursor: nextCursor,
  };
}

function omitData(data: Record<string, unknown>, decision: string, budget: number): Envelope {
  // Measure with truncated: false to match Python orch_json._omit_data.
  const withWarning = makeEnvelope(data, decision, [OMIT_HINT], false);
  if (byteLength(JSON.stringify(withWarning) + "\n") <= budget) {
    withWarning.truncated = true;
    return withWarning;
  }
  return makeEnvelope(data, `action: ${OMIT_HINT}`, [], true);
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
    let row = plan.json;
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

type Row = BoardStatus["rows"][number];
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

function boardItemFields(
  view: BoardStatus,
  row: Row,
  asked: Asked | undefined,
): Record<string, unknown> {
  const held = view.plan.held.has(row.id);
  const hold = held ? view.plan.holds[0] : undefined;
  if (held && (view.plan.holds.length !== 1 || hold === undefined))
    deferNow("board JSON item hold scope needs Python");
  if (row.decisions !== "") deferNow("board JSON decision history needs Python");
  const { harnesses } = row;
  return {
    item: row.item,
    title: row.item,
    id: row.id,
    state: row.state,
    ref: row.ref,
    decision: row.decision,
    note: row.note ?? "",
    after: row.after,
    effective_state: row.state,
    group: row.group,
    lagging: false,
    readiness: held ? "blocked" : row.readiness,
    blockers: row.blockers,
    threads: row.threads,
    needs_owner: asked?.reuse === undefined ? row.needs : false,
    updated_at: row.updated === "" ? null : row.updated,
    ...(Object.keys(harnesses).length === 0 ? {} : { thread_harnesses: harnesses }),
    ...(hold === undefined ? {} : { hold }),
    ...(asked === undefined
      ? {}
      : {
          plan_path: view.path,
          decision_plans: [{ plan: view.plan, row }, ...asked.peers]
            .filter((peer) => !peer.plan.closed)
            .map((peer) => ({
              plan: peer.plan.slug,
              item: peer.row.id,
              ...(peer.plan.owner === null ? {} : { owner: peer.plan.owner }),
            })),
          ...(asked.reuse === undefined ? {} : { reuse_decision: asked.reuse }),
          ...(asked.earlier === undefined ? {} : { earlier_decision: asked.earlier }),
        }),
  };
}

export function boardItem(
  view: BoardStatus,
  row: Row,
  asked: Asked | undefined,
): Record<string, unknown> {
  if (Object.keys(row.harnesses).some((key) => String(Number(key)) === key))
    deferNow("board JSON thread order needs Python");
  return boardItemFields(view, row, asked);
}

function harnessesJson(row: Row): string {
  const seen = new Set<string>();
  const pairs: string[] = [];
  for (const tid of row.threads) {
    if (seen.has(tid) || !Object.hasOwn(row.harnesses, tid)) continue;
    seen.add(tid);
    pairs.push(`${JSON.stringify(tid)}:${JSON.stringify(row.harnesses[tid])}`);
  }
  return `{${pairs.join(",")}}`;
}

function serializeItem(view: BoardStatus, row: Row, asked: Asked | undefined): string {
  const fields = boardItemFields(view, row, asked);
  if (!Object.keys(row.harnesses).some((key) => String(Number(key)) === key)) {
    return JSON.stringify(fields);
  }
  const parts: string[] = [];
  for (const [key, value] of Object.entries(fields)) {
    const encoded = key === "thread_harnesses" ? harnessesJson(row) : JSON.stringify(value);
    parts.push(`${JSON.stringify(key)}:${encoded}`);
  }
  return `{${parts.join(",")}}`;
}

function planJson(view: BoardStatus, asked: ReadonlyMap<Row, Asked>): string {
  const { plan } = view;
  const updated = new Date(Math.floor(plan.mtime) * 1000).toISOString();
  const year = Number(updated.slice(0, 4));
  if (updated.length !== 24 || year < 1 || year > 9999 || view.age >= 1e16)
    deferNow("board JSON timestamp needs Python");
  const head = JSON.stringify({
    plan: plan.slug,
    has_items: plan.rows !== undefined,
    last_updated_at: updated.slice(0, 19) + "+00:00",
  });
  // Python emits integral ages as floats too. Keep that spelling in the JSON number.
  const age = Number.isInteger(view.age) ? view.age.toFixed(1) : String(view.age);
  const tail = JSON.stringify({
    stale: view.stale,
    lag_count: 0,
    owning_thread: plan.owner,
    forge_incomplete: false,
    nudge: null,
    ...(plan.holds.length === 0 ? {} : { holds: plan.holds }),
    threads: [],
  });
  const items = view.rows.map((row) => serializeItem(view, row, asked.get(row))).join(",");
  const marker = '"threads":[]';
  const splitAt = tail.lastIndexOf(marker);
  const withItems = tail.slice(1, splitAt) + `"items":[${items}],` + tail.slice(splitAt);
  return head.slice(0, -1) + ',"age_hours":' + age + "," + withItems;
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
    plans.map((view) => ({ slug: view.plan.slug, json: planJson(view, asked) })),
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
