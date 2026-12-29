import { dirname, resolve } from "node:path";

import { preference } from "../../core/assets.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { deferNow, handled, type SelectionResult } from "../selection/types.ts";
import type { Parsed } from "./args.ts";
import { reviewAdvisories } from "./board-advisories.ts";
import type { Asked } from "./board-answers.ts";
import type { BoardProjection, BoardStatus } from "./board-view.ts";
import { plansEntries, safePath, type BoardEnv } from "./sandbox.ts";

const LANGUAGE = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);
const DEFAULT_BUDGET = 16_384;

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

function item(view: BoardStatus, row: Row, asked: Asked | undefined) {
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
    items: view.rows.map((row) => item(view, row, asked.get(row))),
    threads: [],
  });
  return head.slice(0, -1) + ',"age_hours":' + age + "," + tail.slice(1);
}

/** The default page from orch_json.board_output. A page requiring a cursor defers in full. */
function page(data: Data, decision: string, warnings: string[], plans: string[], close: string[]) {
  const kind = decision.startsWith("action: ") ? "action" : "ok";
  const summary = decision.slice(kind.length + 2);
  const head = JSON.stringify({
    schema: 1,
    ok: true,
    decision: { kind, code: 0, summary, next: kind === "action" ? summary : null },
    warnings,
    data: { ...data, ...(close.length === 0 ? {} : { close_due: close }) },
  });
  const start = head.slice(0, -2) + ',"plans":[';
  const end = ']},"truncated":false,"next_cursor":null}';
  // Python reserves the cursor before deciding which plans fit, even on the last page.
  const budgetEnd =
    plans.length === 0
      ? end
      : `]},"truncated":true,"next_cursor":"p${plans.length}-0000000000000000"}`;
  const metadata = start + end;
  const result = start + plans.join(",") + end;
  if (
    Buffer.byteLength(metadata) + 1 > (plans.length === 0 ? DEFAULT_BUDGET : DEFAULT_BUDGET / 2) ||
    Buffer.byteLength(result) + Buffer.byteLength(budgetEnd) - Buffer.byteLength(end) + 1 >
      DEFAULT_BUDGET
  )
    deferNow("board JSON pagination needs Python");
  return handled(0, [result]);
}

export function boardPage(
  env: BoardEnv,
  parsed: Parsed,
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
    plans.map((view) => planJson(view, asked)),
    close,
  );
}

export function emptyPage(
  env: BoardEnv,
  parsed: Parsed,
  pdir: string,
  language: string,
  advisory: string | undefined,
  exists: boolean,
  backlog: readonly string[] = [],
  decision?: string,
): SelectionResult {
  return boardPage(env, parsed, pdir, language, {
    views: [],
    skipped: 0,
    needsOwner: 0,
    asked: new Map(),
    close: [],
    decision:
      decision ??
      (exists
        ? "ok: 0 item(s) across 0 plan(s); none needs the owner"
        : `ok: no plans folder at ${safePath(env, pdir)}; pass --plans-dir`),
    advisory,
    backlog,
  });
}
