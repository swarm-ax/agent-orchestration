import { basename, join, relative } from "node:path";

import { runItem } from "../../commands-plans/entry.ts";
import { pyStrip } from "../../commands-plans/types.ts";
import { parseFlagsWith, type Flags, type Spec } from "../shared/argv.ts";
import { deferNow, guarded, handled, type CommandResult } from "../shared/result.ts";
import { isAbsent } from "../shared/sandbox.ts";
import { quoted } from "./hold.ts";
import * as m from "./item-meta.ts";
import {
  editPlan,
  locateNamed,
  namesPlan,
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
const MODES = new Set(["sync", "handoff", "ready", "lifecycle"]);
const SPEC: Spec = {
  command: "item",
  valued: {
    "--state": null,
    "--note": null,
    "--ref": null,
    "--after": null,
    "--thread": null,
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

function inProgressAction(plan: Plan, env: PlansEnv, id: string): string {
  const raw = env.env.AGENT_ORCHESTRATION_ASSETS;
  const assets =
    raw !== undefined && raw !== ""
      ? raw
      : join(env.home, ".config/agent-orchestration/assets.yaml");
  const file = basename(plan.path);
  const slug = file.endsWith(".md") ? file.slice(0, -3) : file;
  const std = !MODES.has(slug) && !slug.startsWith("-") && namesPlan(env, assets, slug, plan.path);
  const rel = relative(env.cwd, plan.path);
  const target = std ? slug : rel === basename(rel) || rel.startsWith("-") ? `./${rel}` : rel;
  return `fill <id> and <harness> from the dispatch and run orch.py item ${quoted(target)} ${quoted(id)} '--thread=<id>' '--thread-harness=<harness>'`;
}

function findMatch(host: m.Host, layout: Layout, sel: string, creates: boolean) {
  const counts = new Map<string, number>();
  for (const r of layout.rows) counts.set(r.id, (counts.get(r.id) ?? 0) + 1);
  const infos = layout.rows.map((row) => {
    const [l, w] = [m.cellOf(row, layout.columns, "item"), m.cellOf(row, layout.columns, "what")];
    return {
      row,
      created: false,
      title: w || l || row.id,
      item: [l || row.id, w].filter(Boolean).join(" "),
      legacy: w ? l : "",
    };
  });
  let hit = infos.filter((i) => i.row.id === sel);
  if (hit.length === 0 && !m.GENERATED_ID.test(sel))
    hit = infos.filter((i) => sel === i.title || sel === i.item || sel === i.legacy);
  const found = hit[0];
  if (hit.length > 1 || (found !== undefined && (counts.get(found.row.id) ?? 0) !== 1))
    return "ambiguous" as const;
  if (found !== undefined) return found;
  if (creates && !m.GENERATED_ID.test(sel))
    return m.fresh(layout, sel, host.prefixes.pending?.[0] ?? "pending");
  return deferNow("missing item needs Python");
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

/** The side effects of a state change the oracle runs beyond the row edit; those not ported defer. */
function deferStateEffects(
  host: m.Host,
  plan: Plan,
  row: Row,
  changes: Map<string, string>,
  nextKind: string | undefined,
): void {
  const wasDone = stateKind(row.state, host.folded) === "done";
  if (
    wasDone &&
    nextKind !== "done" &&
    OWNER.exec(changes.get("owner") ?? row.owner)?.[2] !== undefined
  )
    deferNow("reopening owner question writes local asked_at");
  if (nextKind !== "done") return;
  if (host.ledger && !wasDone)
    deferNow("completing an item reads the ledger for the retro advisory");
  if (!isAbsent(`${plan.path}.dispatch.json`)) deferNow("dispatch receipts present");
}

function validateItem(
  host: m.Host,
  plan: Plan,
  layout: Layout,
  sel: string,
  changes: Map<string, string>,
  creates: boolean,
) {
  const found = findMatch(host, layout, sel, creates);
  if (found === "ambiguous") return { result: handled(1, ["action: use a unique item ID"]) };
  const state = changes.get("state");
  if (state !== undefined && stateKind(state, host.folded) === undefined)
    return { result: handled(1, ["action: use a state from preferences.board.state_prefixes"]) };
  if (!m.ITEM_ID.test(found.row.id))
    return {
      result: handled(1, ["action: repair the item's column count or ID, then rerun item"]),
    };
  const bad = checkAfter(layout, found.row, changes);
  if (bad !== undefined) return { result: handled(1, [`action: ${bad}`]) };
  const nextKind = stateKind(state ?? found.row.state, host.folded);
  if (nextKind === "blocked" || nextKind === "needs-owner")
    deferNow("blocked advisory needs repo discovery");
  if (state !== undefined) deferStateEffects(host, plan, found.row, changes, nextKind);
  return { found, nextState: state ?? found.row.state, nextKind };
}

/** The optional columns of the table, once the flags need none the table lacks. */
function columnsFor(layout: Layout, changes: Map<string, string>, json: boolean) {
  const extra = m.extraColumns(layout);
  // The oracle keeps a tag per thread in that column; only the Threads cell is rewritten here.
  if ((json || changes.has("threads")) && m.hasHarnessColumn(layout))
    deferNow("Thread harnesses column");
  if (changes.has("threads") && !extra.has("threads")) deferNow("no Threads column to add");
  return extra;
}

function applyItem(
  env: PlansEnv,
  host: m.Host,
  sel: string,
  changes: Map<string, string>,
  stamp: string,
  creates: boolean,
  json: boolean,
) {
  return (plan: Plan): Edit => {
    if (plan.span === undefined || isClosed(plan))
      return { result: handled(1, ["action: use an open plan with a Current state section"]) };
    const layout = itemsLayout(plan);
    if (layout === undefined || !layout.columns.has("id") || layout.rows.some((r) => !r.wide))
      deferNow("unsupported Items table");
    const c = validateItem(host, plan, layout, sel, changes, creates);
    if (c.result !== undefined) return { result: c.result };
    const ref = changes.get("ref") ?? m.cellOf(c.found.row, layout.columns, "ref");
    if (!json && (changes.has("state") || changes.has("owner")))
      m.requireNoRoute(env, plan, ref, host.folded);
    const extra = columnsFor(layout, changes, json);
    const raw = m.cellOf(c.found.row, extra, "decisions");
    const decisions = changes.size === 0 || json ? m.parseDecisions(raw) : [];
    const threads = m.afterIds(changes.get("threads") ?? m.cellOf(c.found.row, extra, "threads"));
    const created = c.found.created ? { row: c.found.row, title: c.found.title } : undefined;
    const lines = render(plan, layout, new Map([[c.found.row, changes]]), stamp, undefined, {
      extra,
      created,
      folded: host.folded,
      unblocks: host.unblocks,
    });
    const act =
      c.nextKind === "in-progress" && threads.length === 0
        ? inProgressAction(plan, env, c.found.row.id)
        : "none";
    const last = decisions[decisions.length - 1];
    if (json) {
      const data = m.itemData(c.found.row.id, c.found.title, c.nextState, threads, decisions);
      const page = m.jsonPage(true, ownerAction(plan, env, act), data);
      if (Buffer.byteLength(page) >= JSON_LIMIT) deferNow("JSON page past the byte budget");
      return { result: handled(0, [page]), lines };
    }
    const out = [
      `item: ${m.shown(c.found.row.id, 40)} ${m.shown(c.found.title, 130)} -> ${m.shown(c.nextState, 80)}`,
      ...(last === undefined ? [] : [`owner decision: ${m.shown(last.text, 135)}`]),
      `action: ${ownerAction(plan, env, act)}`,
    ];
    return { result: handled(0, out), lines };
  };
}

/** The row fields the flags set, before the oracle's whitespace strip. */
function changesOf(flags: Flags): Map<string, string> {
  const changes = new Map<string, string>();
  for (const k of ["state", "note", "ref", "after"] as const)
    if (typeof flags.get(`--${k}`) === "string") changes.set(k, String(flags.get(`--${k}`)));
  const thread = flags.get("--thread");
  if (typeof thread === "string") changes.set("threads", thread);
  if (flags.has("--no-needs-owner")) changes.set("owner", "no");
  return changes;
}

/** The first flag value the oracle refuses, before it strips them. */
function badValue(changes: Map<string, string>): string | undefined {
  const thread = changes.get("threads");
  if (thread !== undefined && thread !== "" && !m.isThreadId(thread))
    return "give --thread a valid ID (up to 200 characters) or pass --thread '' to clear assignments";
  if ([...changes.values()].some((v) => v !== "" && !m.pyPrintable(v)))
    return "use single-line item values";
  return undefined;
}

/**
 * `orch.py item <plan> <id-or-title>` mutations on an existing row of a UTF-8 plan file.
 * The modes (`ready` is `item-ready.ts`), URL `--ref` (`://`), `--needs-owner`, `--thread-harness`,
 * `--replace-thread`, a repeated `--thread`, `--dispatch`,
 * `--complete-event`, `--from`, `--by-ref`, `--json`, and blocked/needs-owner advisories defer.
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
    const flags = parseFlagsWith(rules, SPEC, rest);
    const json = flags.has("--json");
    const fin = (done: CommandResult): CommandResult => (json ? m.jsonRefusal(done) : done);
    const refRaw = flags.get("--ref");
    if (typeof refRaw === "string" && refRaw.includes("://"))
      deferNow("--ref URL needs Python credential sanitizer");
    const { stamp } = m.parseNow(flags.get("--now"), env);
    const host = m.itemHost(env);
    const path = locateNamed(env, name);
    if (path === undefined) return runItem(argv, env);
    const changes = changesOf(flags);
    const bad = badValue(changes);
    if (bad !== undefined) return fin(handled(1, [`action: ${bad}`]));
    for (const [k, v] of changes) changes.set(k, pyStrip(v));
    if (json && changes.size === 0 && !flags.has("--new"))
      deferNow("item --json without changes reads the row without writing");
    const item = pyStrip(sel);
    if (item === "" || !m.pyPrintable(sel))
      return fin(handled(1, ["action: give the item a single-line title or ID"]));
    try {
      return fin(
        editPlan(env, path, applyItem(env, host, item, changes, stamp, flags.has("--new"), json)),
      );
    } catch (error) {
      if (error instanceof Unsupported) return runItem(argv, env);
      throw error;
    }
  });
}
