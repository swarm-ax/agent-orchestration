import { basename } from "node:path";

import { runItem } from "../../commands-plans/entry.ts";
import { pyStrip } from "../../commands-plans/types.ts";
import { parseFlagsWith, type Flags, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import * as m from "./item-meta.ts";
import {
  assignThreads,
  inProgressAction,
  leftovers,
  MODES,
  badThreads,
  storedTags,
  takeThreads,
  unrecognized,
  threadFlags,
  threadsCell,
  type ThreadFlags,
} from "./item-threads.ts";
import {
  editPlan,
  locateNamed,
  plainName,
  readPlan,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import {
  isClosed,
  itemsLayout,
  OWNER,
  render,
  stateKind,
  Unsupported,
  type Layout,
  type Row,
} from "./table.ts";

const JSON_LIMIT = 16_384;
const SPEC: Spec = {
  command: "item",
  valued: {
    "--state": null,
    "--note": null,
    "--ref": null,
    "--after": null,
    "--thread-harness": null,
    "--replace-thread": null,
    "--now": null,
  },
  switches: ["--no-needs-owner", "--new", "--json"],
  required: [],
};

function ownerAction(plan: Plan, env: PlansEnv, decision: string): string {
  if (m.findPlanOwner(plan) !== undefined) return decision;
  const e = env.env;
  if (
    e.T3CODE_THREAD_ID !== undefined ||
    e.CODEX_THREAD_ID !== undefined ||
    e.AGENT_ORCHESTRATION_HARNESS !== undefined
  )
    deferNow("harness thread env present");
  const act = `add Owner thread: <owning-thread-id> as the first field under Current state in ${m.shown(basename(plan.path))}`;
  return decision === "none" ? act : `${act}; then ${decision}`;
}

/** `_apply_item`'s `--after` checks: distinct IDs of existing rows (a row `--new` adds counts) that keep the graph acyclic. */
function checkAfter(layout: Layout, target: Row, changes: Map<string, string>): string | undefined {
  const value = changes.get("after");
  if (value === undefined) return undefined;
  const deps = m.afterIds(value);
  const unique = new Set(deps).size === deps.length;
  const rows = layout.rows.includes(target) ? layout.rows : [...layout.rows, target];
  const counts = rows.filter((r) => deps.includes(r.id)).map((r) => r.id);
  if (!unique || deps.some((d) => !m.ITEM_ID.test(d) || counts.filter((c) => c === d).length !== 1))
    return "give --after a comma-separated list of distinct existing IDs";
  const edges = rows.map((r) => ({
    id: r.id,
    after: r === target ? deps : m.afterIds(m.cellOf(r, layout.columns, "after")),
  }));
  const own = edges[rows.indexOf(target)];
  if (own !== undefined && m.dependsOnSelf(own, edges))
    return "choose --after IDs that keep the dependency graph acyclic";
  changes.set("after", deps.join(", "));
  return undefined;
}

/**
 * The side effects of a state change the oracle runs beyond the row edit; those not ported defer.
 * True when the change completes the row beside a ledger, which reads it for the retro advisory.
 */
function stateEffects(
  host: m.Host,
  plan: Plan,
  row: Row,
  changes: Map<string, string>,
  nextKind: string | undefined,
): boolean {
  const wasDone = stateKind(row.state, host.folded) === "done";
  if (
    wasDone &&
    nextKind !== "done" &&
    OWNER.exec(changes.get("owner") ?? row.owner)?.[2] !== undefined
  )
    deferNow("reopening owner question writes local asked_at");
  if (nextKind !== "done") return false;
  if (!isAbsent(`${plan.path}.dispatch.json`)) deferNow("dispatch receipts present");
  return host.ledger && !wasDone;
}

function validateItem(
  host: m.Host,
  plan: Plan,
  layout: Layout,
  sel: string,
  changes: Map<string, string>,
  creates: boolean,
  threads: ThreadFlags,
  columns: ReadonlyMap<string, number>,
) {
  const pending = creates ? (host.prefixes.pending?.[0] ?? "pending") : undefined;
  const found = m.findMatch(layout, sel, pending);
  if (found === "ambiguous") return { result: handled(1, ["action: use a unique item ID"]) };
  const state = changes.get("state");
  if (state !== undefined && stateKind(state, host.folded) === undefined)
    return { result: handled(1, ["action: use a state from preferences.board.state_prefixes"]) };
  if (!m.ITEM_ID.test(found.row.id))
    return {
      result: handled(1, ["action: repair the item's column count or ID, then rerun item"]),
    };
  if (found.created && threads.replace !== undefined)
    return { result: handled(1, ["action: use --replace-thread on an existing item"]) };
  const bad =
    assignThreads(found.row, columns, threads, changes) ?? checkAfter(layout, found.row, changes);
  if (bad !== undefined) return { result: handled(1, [`action: ${bad}`]) };
  const nextKind = stateKind(state ?? found.row.state, host.folded);
  if (nextKind === "blocked" || nextKind === "needs-owner")
    deferNow("blocked advisory needs repo discovery");
  const retro = state !== undefined && stateEffects(host, plan, found.row, changes, nextKind);
  return { found, nextState: state ?? found.row.state, nextKind, retro };
}

/** The columns the changed row needs and the table lacks, in the order the oracle appends them. */
const addedColumns = (extra: ReadonlyMap<string, number>, changes: Map<string, string>): string[] =>
  ["threads", "thread_harnesses"].filter((key) => changes.has(key) && !extra.has(key));

function applyItem(
  env: PlansEnv,
  host: m.Host,
  sel: string,
  changes: Map<string, string>,
  stamp: string,
  creates: boolean,
  json: boolean,
  given: ThreadFlags,
) {
  const advise = m.retroAdvisor(env, host.defaultRepo, stamp);
  return (plan: Plan): Edit => {
    if (plan.span === undefined || isClosed(plan))
      return { result: handled(1, ["action: use an open plan with a Current state section"]) };
    const layout = itemsLayout(plan);
    if (layout === undefined || !layout.columns.has("id") || layout.rows.some((r) => !r.wide))
      deferNow("unsupported Items table");
    const extra = m.extraColumns(layout);
    // Each attempt (unlocked, then locked) starts from the flags: the thread steps rewrite them.
    const fields = new Map(changes);
    const columns = new Map([...layout.columns, ...extra]);
    const c = validateItem(host, plan, layout, sel, fields, creates, given, columns);
    if (c.result !== undefined) return { result: c.result };
    const ref = fields.get("ref") ?? m.cellOf(c.found.row, layout.columns, "ref");
    if (!json && (fields.has("state") || fields.has("owner")))
      m.requireNoRoute(env, plan, ref, host);
    // `--json` reports the tags too, which only the oracle prints.
    if (json && (extra.has("thread_harnesses") || fields.has("thread_harnesses")))
      deferNow("Thread harnesses column");
    const raw = m.cellOf(c.found.row, extra, "decisions");
    const decisions = fields.size === 0 || json ? m.parseDecisions(raw) : [];
    const threads = m.afterIds(fields.get("threads") ?? m.cellOf(c.found.row, extra, "threads"));
    const created = c.found.created ? { row: c.found.row, title: c.found.title } : undefined;
    const lines = render(plan, layout, new Map([[c.found.row, fields]]), stamp, undefined, {
      extra,
      addColumns: addedColumns(extra, fields),
      created,
      folded: host.folded,
      unblocks: host.unblocks,
    });
    const advisory = c.retro ? advise(plan) : undefined;
    const answer = answerOf(env, plan, c, threads, decisions, json, advisory);
    return { result: answer, lines };
  };
}

type Answer = {
  found: { row: Row; title: string };
  nextState: string;
  nextKind: string | undefined;
};

/** The next action: dispatch an in-progress row that no thread holds yet. */
const nextAction = (plan: Plan, env: PlansEnv, c: Answer, threads: string[]): string =>
  c.nextKind === "in-progress" && threads.length === 0
    ? inProgressAction(plan, env, c.found.row.id)
    : "none";

/** The `--json` page of the row, ending with `action`; the retro advisory follows the decisions. */
function jsonAnswer(
  c: Answer,
  threads: string[],
  decisions: m.DecisionEntry[],
  action: string,
  tags?: ReadonlyMap<string, string>,
  advisory?: string,
): CommandResult {
  const data = m.itemData(c.found.row.id, c.found.title, c.nextState, threads, decisions, tags, advisory);
  const page = m.jsonPage(true, action, data);
  if (Buffer.byteLength(page) >= JSON_LIMIT) deferNow("JSON page past the byte budget");
  return handled(0, [page]);
}

/** What the edit prints: the `--json` page, or the row line, the owner decision and the next action. */
function answerOf(
  env: PlansEnv,
  plan: Plan,
  c: Answer,
  threads: string[],
  decisions: m.DecisionEntry[],
  json: boolean,
  advisory: string | undefined,
): CommandResult {
  const act = nextAction(plan, env, c, threads);
  if (json) return jsonAnswer(c, threads, decisions, ownerAction(plan, env, act), undefined, advisory);
  const last = decisions[decisions.length - 1];
  return handled(0, [
    ...(advisory === undefined ? [] : [`advisory: ${advisory}`]),
    `item: ${m.shown(c.found.row.id, 40)} ${m.shown(c.found.title, 130)} -> ${m.shown(c.nextState, 80)}`,
    ...(last === undefined ? [] : [`owner decision: ${m.shown(last.text, 135)}`]),
    `action: ${ownerAction(plan, env, act)}`,
  ]);
}

/** The row fields the flags set, before the oracle's whitespace strip. */
function changesOf(flags: Flags, ids: readonly string[] | undefined): Map<string, string> {
  const changes = new Map<string, string>();
  for (const k of ["state", "note", "ref", "after"] as const)
    if (typeof flags.get(`--${k}`) === "string") changes.set(k, String(flags.get(`--${k}`)));
  if (ids !== undefined) changes.set("threads", threadsCell(ids));
  if (flags.has("--no-needs-owner")) changes.set("owner", "no");
  return changes;
}

/** The first flag value the oracle refuses, before it strips them. */
function badValue(changes: Map<string, string>, threads: ThreadFlags): string | undefined {
  const bad = badThreads(threads);
  if (bad !== undefined) return bad;
  if ([...changes.values()].some((v) => v !== "" && !m.pyPrintable(v)))
    return "use single-line item values";
  return undefined;
}

/** The oracle's strip of every value. */
function stripValues(changes: Map<string, string>): void {
  for (const [k, v] of changes) changes.set(k, pyStrip(v));
}

/**
 * `item <plan> <id> --json` without a change: the row, read unlocked, and nothing written. A plan
 * that is not written gets no Owner thread advice (`_item_owner_action`).
 */
function readItem(host: m.Host, plan: Plan, env: PlansEnv, sel: string): CommandResult {
  const layout = itemsLayout(plan);
  if (
    plan.span === undefined ||
    isClosed(plan) ||
    layout === undefined ||
    !layout.columns.has("id") ||
    layout.rows.some((r) => !r.wide)
  )
    deferNow("item --json reads a plan the port does not model");
  const extra = m.extraColumns(layout);
  const found = m.findMatch(layout, sel, undefined);
  if (found === "ambiguous") return handled(1, ["action: use a unique item ID"]);
  if (!m.ITEM_ID.test(found.row.id)) deferNow("item ID needs Python");
  const threads = m.afterIds(m.cellOf(found.row, extra, "threads"));
  const tags = storedTags(m.cellOf(found.row, extra, "thread_harnesses"), threads);
  const decisions = m.parseDecisions(m.cellOf(found.row, extra, "decisions"));
  const { state } = found.row;
  const c = { found, nextState: state, nextKind: stateKind(state, host.folded) };
  return jsonAnswer(c, threads, decisions, nextAction(plan, env, c, threads), tags);
}

/** The refusal for a plan that does not exist, the row `--json` reads unchanged, or the edit. */
function itemResult(
  env: PlansEnv,
  host: m.Host,
  path: string | undefined,
  item: string,
  changes: Map<string, string>,
  stamp: string,
  flags: Flags,
  threads: ThreadFlags,
): CommandResult {
  if (path === undefined)
    return handled(1, ["action: use a readable plan file and grant write access for item updates"]);
  const [json, creates] = [flags.has("--json"), flags.has("--new")];
  if (json && !creates && changes.size === 0)
    return readPlan(env, path, (plan) => readItem(host, plan, env, item));
  return editPlan(env, path, applyItem(env, host, item, changes, stamp, creates, json, threads));
}

/**
 * `orch.py item <plan> <id-or-title>` mutations on an existing row of a UTF-8 plan file.
 * The modes (`ready` is `item-ready.ts`), URL `--ref` (`://`), `--needs-owner`, `--dispatch`,
 * `--complete-event`, `--from`, `--by-ref`, and blocked/needs-owner advisories defer.
 */
export function runPlansItem(argv: readonly string[], env: PlansEnv): CommandResult {
  return guarded(() => {
    const rules = m.argumentRules(env);
    for (const token of argv) rules.token(token);
    const [name, sel, ...rest] = argv;
    if (
      name === undefined ||
      sel === undefined ||
      sel === "" ||
      MODES.has(name) ||
      [name, sel].some((s) => s.startsWith("-"))
    )
      return runItem(argv, env);
    const taken = takeThreads(rules, rest, Object.keys(SPEC.valued));
    const { flags: given, extras } = leftovers(taken.rest, Object.keys(SPEC.valued));
    const flags = parseFlagsWith(rules, SPEC, given);
    const threads = threadFlags(flags, taken.ids);
    const json = flags.has("--json");
    const fin = (done: CommandResult): CommandResult => (json ? m.jsonRefusal(done) : done);
    const refRaw = flags.get("--ref");
    if (typeof refRaw === "string" && refRaw.includes("://"))
      deferNow("--ref URL needs Python credential sanitizer");
    if (extras.length > 0) return unrecognized(sel, extras, env);
    const { stamp } = m.parseNow(flags.get("--now"), env);
    const host = m.itemHost(env);
    const path = locateNamed(env, name);
    if (path === undefined && !plainName(name)) return runItem(argv, env);
    const changes = changesOf(flags, taken.ids);
    const bad = badValue(changes, threads);
    if (bad !== undefined) return fin(handled(1, [`action: ${bad}`]));
    stripValues(changes);
    const item = pyStrip(sel);
    if (item === "" || !m.pyPrintable(sel))
      return fin(handled(1, ["action: give the item a single-line title or ID"]));
    try {
      return fin(itemResult(env, host, path, item, changes, stamp, flags, threads));
    } catch (error) {
      if (error instanceof Unsupported) return runItem(argv, env);
      throw error;
    }
  });
}
