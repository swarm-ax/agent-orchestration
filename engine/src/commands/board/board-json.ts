import { dirname, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { blake2b8Hex } from "./blake2b8.ts";
import { reviewAdvisories } from "./board-advisories.ts";
import type { Asked } from "./board-answers.ts";
import type { BoardProjection, BoardStatus } from "./board-view.ts";
import { plansEntries, safePath, type BoardEnv } from "./sandbox.ts";

const LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const DEFAULT_BUDGET = 16_384;
const OMIT_HINT = "rerun with --fields or a larger --limit for omitted data";

type Envelope = {
  schema: 1;
  ok: true;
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
): Envelope {
  const kind = decision.startsWith("action: ") ? "action" : "ok";
  const summary = decision.slice(kind.length + 2);
  return {
    schema: 1,
    ok: true,
    decision: { kind, code: 0, summary, next: kind === "action" ? summary : null },
    warnings,
    data,
    truncated,
    next_cursor: nextCursor,
  };
}

function omitData(data: Record<string, unknown>, decision: string, budget: number): Envelope {
  const withWarning = makeEnvelope(data, decision, [OMIT_HINT], true);
  if (byteLength(JSON.stringify(withWarning) + "\n") <= budget) return withWarning;
  return makeEnvelope(data, `action: ${OMIT_HINT}`, [], true);
}

/** `orch_json.board_output` for offset 0 and the default byte budget. */
function page(
  data: Data,
  decision: string,
  warnings: string[],
  plans: readonly PlanEntry[],
  close: string[],
) {
  const signature = blake2b8Hex(JSON.stringify(plans.map((plan) => plan.slug)) + "\n");
  const fullData: Record<string, unknown> = {
    ...data,
    ...(close.length === 0 ? {} : { close_due: close }),
    plans: [],
  };
  let env = makeEnvelope(fullData, decision, warnings);
  const metadataBudget = plans.length > 0 ? Math.floor(DEFAULT_BUDGET / 2) : DEFAULT_BUDGET;
  if (byteLength(JSON.stringify(env) + "\n") > metadataBudget) {
    env = omitData({ plans: [] }, decision, metadataBudget);
  }
  if (plans.length === 0) return handled(0, [JSON.stringify(env)]);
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
  for (const plan of plans) {
    let row = plan.json;
    let rowSize = byteLength(row) + (rows.length > 0 ? 1 : 0);
    if (size + rowSize > DEFAULT_BUDGET) {
      if (rows.length > 0) break;
      row = JSON.stringify({ plan: plan.slug, omitted: true });
      rowSize = byteLength(row);
      truncated = true;
    }
    if (size + rowSize > DEFAULT_BUDGET) {
      return handled(1, ["action: use a larger board --limit to fit the plan identifier"]);
    }
    rows.push(row);
    size += rowSize;
  }
  const hasMore = rows.length < plans.length;
  const nextCursor = hasMore ? `"p${rows.length}-${signature}"` : "null";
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
  stalled_conversations: string[];
  backlog?: readonly string[];
};

/** The page's language; a forge cache, which adds to the page, defers. */
export function boardPageLanguage(env: BoardEnv, assets: AssetsView | undefined): string {
  const dir = dirname(resolve(env.cwd, env.assetsPath));
  const files = plansEntries(dir) ?? [];
  if (files.includes(".forge-states.json")) deferNow("forge cache needs Python");
  const language = assets === undefined ? undefined : preference(assets.raw, "board.language");
  return typeof language === "string" && LANGUAGE.test(language) ? language : "en";
}

export function boardItem(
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
  if (Object.keys(harnesses).some((key) => String(Number(key)) === key))
    deferNow("board JSON thread order needs Python");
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

function planJson(view: BoardStatus, asked: ReadonlyMap<Row, Asked>): string {
  const { plan } = view;
  const updated = new Date(Math.floor(plan.mtime) * 1000).toISOString();
  if (updated.length !== 24 || view.age >= 1e8) deferNow("board JSON timestamp needs Python");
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
    items: view.rows.map((row) => boardItem(view, row, asked.get(row))),
    threads: [],
  });
  return head.slice(0, -1) + ',"age_hours":' + age + "," + tail.slice(1);
}

export function boardPage(
  env: BoardEnv,
  parsed: { flags: ReadonlyMap<string, string | true> },
  pdir: string,
  language: string,
  projection: BoardProjection,
): SelectionResult {
  const { views, skipped, needsOwner, asked, close, decision, advisory, backlog } = projection;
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
  const data = {
    plans_dir: safePath(env, pdir),
    skipped,
    unreadable: [],
    needs_owner: needsOwner,
    stale_plans: views.filter((view) => view.stale).map((view) => view.plan.slug),
    language,
    stalled_conversations: [],
    ...(backlog.length === 0 ? {} : { backlog }),
  };
  return page(
    data,
    decision,
    [
      ...(advisory === undefined ? [] : [advisory]),
      // Python reads them for the repositories of the listed plans, so none without a plan.
      ...(views.length === 0 ? [] : reviewAdvisories(env, parsed.flags.get("--assets"))),
    ],
    plans.map((view) => ({ slug: view.plan.slug, json: planJson(view, asked) })),
    close,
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
