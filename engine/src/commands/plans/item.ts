import { basename } from "node:path";

import { runItem } from "../../commands-plans/entry.ts";
import { parseFlagsWith, type Flags, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import {
  asksOwner,
  badValue,
  changesOf,
  cleanRef,
  reviseQuestion,
  stripValues,
} from "./item-changes.ts";
import { completeEvent, reserveDispatch, retireDispatches } from "./item-dispatch.ts";
import * as m from "./item-meta.ts";
import {
  assignThreads,
  inProgressAction,
  leftovers,
  MODES,
  storedTags,
  takeThreads,
  unrecognized,
  threadFlags,
  type ThreadFlags,
} from "./item-threads.ts";
import {
  editPlan,
  locateItem,
  readPlan,
  type Edit,
  type Plan,
  type PlansEnv,
} from "./plan-file.ts";
import {
  isClosed,
  itemsLayout,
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
    "--needs-owner": null,
    "--owner-thread": null,
  },
  switches: ["--no-needs-owner", "--new", "--json"],
  required: [],
  exclusive: [["--needs-owner", "--no-needs-owner"]],
  dash: ["--ref"],
  // `--ref` is excluded because argparse's type runs credential stripping on every occurrence.
  lastWins: [
    "--state",
    "--note",
    "--after",
    "--thread-harness",
    "--replace-thread",
    "--now",
    "--needs-owner",
    "--owner-thread",
    "--no-needs-owner",
    "--new",
    "--json",
  ],
};

function ownerAction(plan: Plan, env: PlansEnv, decision: string, owner?: string): string {
  if (m.findPlanOwner(plan) !== undefined) return decision;
  const value = owner ?? m.harnessOwner(env) ?? "<owning-thread-id>";
  const act = `add Owner thread: ${value} as the first field under Current state in ${m.shown(basename(plan.path))}`;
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

/** Default pending state when `--new` is passed or `sel` is a title (not an `ITEM_ID`). */
const pendingFor = (host: m.Host, sel: string, creates: boolean): string | undefined =>
  creates || !m.ITEM_ID.test(sel) ? (host.prefixes.pending?.[0] ?? "pending") : undefined;

function validateItem(
  host: m.Host,
  plan: Plan,
  layout: Layout,
  sel: string,
  changes: Map<string, string>,
  creates: boolean,
  threads: ThreadFlags,
  columns: ReadonlyMap<string, number>,
  home: string,
) {
  const found = m.findMatch(layout, sel, pendingFor(host, sel, creates));
  if (found === "ambiguous") return { result: handled(1, ["action: use a unique item ID"]) };
  if (found === "missing") return { result: handled(1, [m.missingItem(sel, plan.path, home)]) };
  const state = changes.get("state");
  if (state !== undefined && stateKind(state, host.folded) === undefined)
    return { result: handled(1, ["action: use a state from preferences.board.state_prefixes"]) };
  if (!found.row.wide || !m.ITEM_ID.test(found.row.id))
    return {
      result: handled(1, ["action: repair the item's column count or ID, then rerun item"]),
    };
  if (found.created && threads.replace !== undefined)
    return { result: handled(1, ["action: use --replace-thread on an existing item"]) };
  const bad =
    assignThreads(found.row, columns, threads, changes) ?? checkAfter(layout, found.row, changes);
  if (bad !== undefined) return { result: handled(1, [`action: ${bad}`]) };
  const nextKind = stateKind(state ?? found.row.state, host.folded);
  const blocked =
    asksOwner(changes) ||
    (state !== undefined && (nextKind === "blocked" || nextKind === "needs-owner"));
  const closing = state !== undefined && nextKind === "done";
  const retro = closing && host.ledger && stateKind(found.row.state, host.folded) !== "done";
  const reopens = nextKind !== "done" && stateKind(found.row.state, host.folded) === "done";
  return { found, nextState: state ?? found.row.state, nextKind, retro, blocked, reopens, closing };
}

/** `"; ".join(filter(None, (blocked, retro)))`: the blocked advisory, then the retro advisory. */
const joined = (...lines: (string | undefined)[]): string | undefined =>
  lines.filter((line) => line !== undefined).join("; ") || undefined;

/** The columns the changed row needs and the table lacks, in the order the oracle appends them. */
const addedColumns = (extra: ReadonlyMap<string, number>, changes: Map<string, string>): string[] =>
  ["threads", "thread_harnesses", "asked_at", "rejected_decisions"].filter(
    (key) => changes.has(key) && !extra.has(key),
  );

function applyItem(
  env: PlansEnv,
  host: m.Host,
  sel: string,
  changes: Map<string, string>,
  { stamp, local }: m.Now,
  creates: boolean,
  json: boolean,
  given: ThreadFlags,
  owner?: string,
) {
  const [advise, warn] = [
    m.retroAdvisor(env, host.defaultRepo, stamp),
    m.blockedAdvisor(env, host, stamp),
  ];
  return (plan: Plan): Edit => {
    if (plan.span === undefined || isClosed(plan))
      return { result: handled(1, ["action: use an open plan with a Current state section"]) };
    const layout = itemsLayout(plan, true);
    if (layout === undefined) deferNow("unsupported Items table");
    const extra = m.extraColumns(layout);
    // Each attempt (unlocked, then locked) starts from the flags: the thread steps rewrite them.
    const fields = new Map(changes);
    const columns = new Map([...layout.columns, ...extra]);
    const c = validateItem(host, plan, layout, sel, fields, creates, given, columns, env.home);
    if (c.result !== undefined) return { result: c.result };
    reviseQuestion(c.found.row, extra, fields, c.reopens, local);
    const ref = fields.get("ref") ?? m.cellOf(c.found.row, layout.columns, "ref");
    if (!json && (fields.has("state") || fields.has("owner")))
      m.requireNoRoute(env, plan, ref, host);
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
      repairColumns: true,
    });
    const at = [plan, layout, c.found.row, ref] as const;
    const advisory = joined(c.blocked ? warn(at) : undefined, c.retro ? advise(plan) : undefined);
    const tags = itemTags(json, fields, c.found.row, extra, threads);
    const retirement = c.closing
      ? retireDispatches(plan.path, new Set([c.found.row.id]))
      : undefined;
    const extraOutput = { advisory, tags, retired: retirement?.count ?? 0 };
    const answer = answerOf(env, plan, c, threads, decisions, json, extraOutput, owner);
    return { result: answer, lines, commit: retirement?.commit };
  };
}

function itemTags(
  json: boolean,
  fields: ReadonlyMap<string, string>,
  row: Row,
  extra: ReadonlyMap<string, number>,
  threads: readonly string[],
): ReadonlyMap<string, string> | undefined {
  if (!json) return undefined;
  return storedTags(
    fields.get("thread_harnesses") ?? m.cellOf(row, extra, "thread_harnesses"),
    threads,
  );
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
  extra?: m.ItemExtra,
): CommandResult {
  const data = m.itemData(c.found.row.id, c.found.title, c.nextState, threads, decisions, extra);
  const page = m.jsonPage(true, action, data);
  if (Buffer.byteLength(page + "\n") <= JSON_LIMIT) return handled(0, [page]);
  const hint = "rerun with --fields or a larger --limit for omitted data";
  const omitted = m.jsonPage(true, action, "{}", [hint], true);
  return handled(0, [
    Buffer.byteLength(omitted + "\n") <= JSON_LIMIT
      ? omitted
      : m.jsonPage(true, hint, "{}", [], true),
  ]);
}

/** What the edit prints: the `--json` page, or the row line, the owner decision and the next action. */
function answerOf(
  env: PlansEnv,
  plan: Plan,
  c: Answer,
  threads: string[],
  decisions: m.DecisionEntry[],
  json: boolean,
  extra: m.ItemExtra & { retired: number },
  owner?: string,
): CommandResult {
  const act = nextAction(plan, env, c, threads);
  if (json) return jsonAnswer(c, threads, decisions, ownerAction(plan, env, act, owner), extra);
  const { advisory, retired } = extra;
  const last = decisions[decisions.length - 1];
  return handled(0, [
    ...(advisory === undefined ? [] : [`advisory: ${advisory}`]),
    ...(retired === 0
      ? []
      : [`note: retired ${retired} pending dispatch receipt(s) for the closed item`]),
    `item: ${m.shown(c.found.row.id, 40)} ${m.shown(c.found.title, 130)} -> ${m.shown(c.nextState, 80)}`,
    ...(last === undefined ? [] : [`owner decision: ${m.shown(last.text, 135)}`]),
    `action: ${ownerAction(plan, env, act, owner)}`,
  ]);
}

/**
 * `item <plan> <id> --json` without a change: the row, read unlocked, and nothing written. A plan
 * that is not written gets no Owner thread advice (`_item_owner_action`).
 */
function readItem(host: m.Host, plan: Plan, env: PlansEnv, sel: string): CommandResult {
  const layout = itemsLayout(plan, true);
  if (layout === undefined)
    return handled(1, [
      m.missingItem(
        sel,
        plan.path,
        env.home,
        "action: use a readable item row or pass --new to create it",
      ),
    ]);
  const extra = m.extraColumns(layout);
  const found = m.findMatch(layout, sel, undefined);
  if (found === "ambiguous") return handled(1, ["action: use a unique item ID"]);
  if (found === "missing") {
    const title = "action: use a readable item row or pass --new to create it";
    return handled(1, [m.missingItem(sel, plan.path, env.home, title)]);
  }
  if (!found.row.wide)
    return handled(1, ["action: use a readable item row or pass --new to create it"]);
  const threads = m.afterIds(m.cellOf(found.row, extra, "threads"));
  const tags = storedTags(m.cellOf(found.row, extra, "thread_harnesses"), threads);
  const decisions = m.parseDecisions(m.cellOf(found.row, extra, "decisions"));
  const { state } = found.row;
  const c = { found, nextState: state, nextKind: stateKind(state, host.folded) };
  return jsonAnswer(c, threads, decisions, nextAction(plan, env, c, threads), { tags });
}

/** The refusal for a plan that does not exist, the row `--json` reads unchanged, or the edit. */
function itemResult(
  env: PlansEnv,
  host: m.Host,
  path: string | undefined,
  item: string,
  changes: Map<string, string>,
  now: m.Now,
  flags: Flags,
  threads: ThreadFlags,
  owner?: string,
): CommandResult {
  if (path === undefined)
    return handled(1, ["action: use a readable plan file and grant write access for item updates"]);
  const [json, creates] = [flags.has("--json"), flags.has("--new")];
  if (json && !creates && changes.size === 0)
    return readPlan(env, path, (plan) => readItem(host, plan, env, item));
  const state = changes.get("state");
  const done = state !== undefined && stateKind(state, host.folded) === "done";
  return editPlan(
    env,
    path,
    applyItem(env, host, item, changes, now, creates, json, threads, owner),
    done,
  );
}

const ADVISORY = "advisory: removed URL credentials or forge query/fragment from --ref\n";

function ownerThread(flags: Flags): { owner: string | undefined; bad?: CommandResult } {
  if (!flags.has("--owner-thread")) return { owner: undefined };
  const raw = flags.get("--owner-thread");
  if (typeof raw !== "string" || !m.isThreadId(raw))
    return {
      owner: undefined,
      bad: handled(1, ["action: pass a valid owning conversation ID with --owner-thread"]),
    };
  return { owner: raw };
}

function missingItemWithFlags(
  argv: readonly string[],
  rules: ReturnType<typeof m.argumentRules>,
): CommandResult | undefined {
  const [name, sel] = argv;
  if (
    name === undefined ||
    name.startsWith("-") ||
    MODES.has(name) ||
    sel === undefined ||
    !sel.startsWith("-")
  )
    return undefined;
  const [flags, cleaned] = cleanRef(parseFlagsWith(rules, SPEC, argv.slice(1)));
  const done = handled(1, [
    "action: pass a plan and item, or use item lifecycle <plan> with --event-file or --snapshot; see item --help",
  ]);
  const shaped = flags.has("--json") ? m.jsonRefusal(done) : done;
  return cleaned && shaped.status === "handled"
    ? {
        status: "handled",
        exitCode: shaped.exitCode,
        stdout: shaped.stdout,
        stderr: ADVISORY + shaped.stderr,
      }
    : shaped;
}

/**
 * `orch.py item <plan> <id-or-title>` mutations on an existing row of a UTF-8 plan file.
 * The modes (`ready` is `item-ready.ts`), dispatch recording, `--from` and
 * `--by-ref` defer. A `--ref` the rewrite changes puts its advisory first on stderr; with
 * `--ref`, the fallback to `runItem` always defers.
 */
export function runPlansItem(argv: readonly string[], env: PlansEnv): CommandResult {
  return guarded(() => {
    const rules = m.argumentRules(env);
    for (const token of argv) rules.token(token);
    const missing = missingItemWithFlags(argv, rules);
    if (missing !== undefined) return missing;
    const [name, sel, ...rest] = argv;
    if (
      name === undefined ||
      sel === undefined ||
      sel === "" ||
      MODES.has(name) ||
      [name, sel].some((s) => s.startsWith("-"))
    )
      return runItem(argv, env);
    if (rest.some((s) => s === "--complete-event" || s.startsWith("--complete-event=")))
      return completeEvent(env, name, sel, rest);
    if (rest.some((s) => s === "--dispatch" || s.startsWith("--dispatch=")))
      return reserveDispatch(env, name, sel, rest);
    const taken = takeThreads(rules, rest, Object.keys(SPEC.valued));
    const { flags: given, extras } = leftovers(taken.rest, Object.keys(SPEC.valued));
    const [flags, cleaned] = cleanRef(parseFlagsWith(rules, SPEC, given));
    const threads = threadFlags(flags, taken.ids);
    const json = flags.has("--json");
    const advise = (done: CommandResult): CommandResult =>
      cleaned && done.status === "handled"
        ? {
            status: "handled",
            exitCode: done.exitCode,
            stdout: done.stdout,
            stderr: ADVISORY + done.stderr,
          }
        : done;
    const fin = (done: CommandResult): CommandResult => advise(json ? m.jsonRefusal(done) : done);
    if (extras.length > 0) return advise(unrecognized(sel, extras, env));
    const now = m.parseNow(flags.get("--now"), env);
    const host = m.itemHost(env);
    const path = locateItem(env, name);
    const changes = changesOf(flags, taken.ids, now.local);
    const bad = badValue(changes, threads);
    if (bad !== undefined) return fin(handled(1, [`action: ${bad}`]));
    stripValues(changes);
    const { owner, bad: badOwner } = ownerThread(flags);
    if (badOwner !== undefined) return fin(badOwner);
    const item = m.pyStrip(sel);
    if (item === "" || !m.pyPrintable(sel))
      return fin(handled(1, ["action: give the item a single-line title or ID"]));
    try {
      return fin(itemResult(env, host, path, item, changes, now, flags, threads, owner));
    } catch (error) {
      if (error instanceof Unsupported) return runItem(argv, env);
      throw error;
    }
  });
}
