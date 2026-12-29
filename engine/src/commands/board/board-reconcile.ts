// `orch.py board --reconcile`: plan-ref states, signature reconciliation and live issue flow
// over `.forge-states.json`. The preference route stages its cache updates until report admission.
import { spawnUtf8Exec } from "../../core/git-text.ts";
import { CAP, more, shellQuote, shown } from "../../supervision/text.ts";
import {
  admitCache,
  cachePath,
  createdMicros,
  forgeStates,
  instantOf,
  prepareForgeStates,
} from "../plans/forge-cache.ts";
import { readIssueSignatures, writeIssueSignatures } from "../plans/forge-reconcile.ts";
import { analyze, collectBoardRows } from "../plans/item-sync-refs.ts";
import { forgeRepo } from "../plans/plan-fields.ts";
import * as rf from "./board-reconcile-flow.ts";
import { preparePreference, type ReconcileRead } from "./board-reconcile-preference.ts";
import { admitQuietCandidates, quietLine } from "./board-reconcile-quiet.ts";
import type { BoardStatus, Rank, ReconcileResult } from "./board-view.ts";

const NOTE = "forge reconciliation incomplete (unresolved refs or unavailable access)";
const RES = new Set(["sync", "handoff", "ready", "lifecycle"]);
const byCode = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
const cap = (xs: readonly string[], full: boolean): string[] =>
  full || xs.length <= CAP ? [...xs] : [...xs.slice(0, CAP), more(xs.length - CAP)];
type Flags = ReadonlyMap<string, string | true>;
const cmd = (flags: Flags, base: readonly string[], keep: readonly string[]): string =>
  [
    "orch.py",
    ...base,
    ...keep.flatMap((f) => (typeof flags.get(f) === "string" ? [f, flags.get(f) as string] : [])),
  ]
    .map(shellQuote)
    .join(" ");

function summarizeViews(
  views: readonly BoardStatus[],
  byPlan: ReadonlyMap<string, ReturnType<typeof collectBoardRows>>,
  states: ReadonlyMap<string, "open" | "closed" | "merged">,
  flags: Flags,
  pending: string,
) {
  const lagIdsByPlan = new Map<string, Set<string>>(),
    openDonePlans = new Set<string>(),
    incompletePlans = new Set<string>();
  let anyIncomplete = false;
  const openNotes: string[] = [],
    nudgeLines: string[] = [];
  for (const v of views) {
    const slug = v.plan.slug,
      res = analyze(byPlan.get(slug) ?? [], states);
    const lagIds = new Set(
      res.lagging.filter((x) => !v.plan.held.has(x.row.id)).map((x) => x.row.id),
    );
    lagIdsByPlan.set(slug, lagIds);
    if (res.incomplete) incompletePlans.add(slug);
    anyIncomplete ||= res.incomplete;
    for (const { row, refs } of res.openDone) {
      openDonePlans.add(slug);
      if (!v.plan.held.has(row.id))
        openNotes.push(
          `advisory: ${slug} done item ${row.id} has open ${refs.join(", ")}; close the tracker item or reopen the row with ${cmd(flags, ["item", v.path, row.id, "--state", pending], ["--assets"])}`,
        );
    }
    if (lagIds.size > 0 && v.plan.owner !== null) {
      const target = RES.has(slug) || slug.startsWith("-") ? v.path : slug;
      nudgeLines.push(
        `  action: nudge ${shown(v.plan.owner, 90)} for ${shown(slug, 70)} (${lagIds.size} lagging item(s)); run ${cmd(flags, ["item", "sync", target], ["--assets", "--plans-dir"])}`,
      );
    }
  }
  return { lagIdsByPlan, openDonePlans, incompletePlans, anyIncomplete, openNotes, nudgeLines };
}

function boardRefs(
  views: readonly BoardStatus[],
  folded: Parameters<typeof collectBoardRows>[2],
  batchSize: number,
) {
  const wanted = new Map<string, Set<number>>(),
    byPlan = new Map<string, ReturnType<typeof collectBoardRows>>();
  for (const v of views)
    byPlan.set(
      v.plan.slug,
      collectBoardRows(
        v.rows.map(({ id, state, ref }) => ({ id, state, ref })),
        v.plan.repo ?? undefined,
        folded,
        batchSize,
        wanted,
      ),
    );
  return { wanted, byPlan };
}

export const makeBoardReconcile = (
  env: { cwd: string; assetsPath: string; env?: NodeJS.ProcessEnv },
  flags: Flags,
  _nudgeExists: boolean,
  assetsRaw: Parameters<typeof rf.forgeOpts>[0] | undefined,
  folded: Parameters<typeof collectBoardRows>[2],
  pending: string,
  // The ranked path: the board preference, or a ranking backlog under `--reconcile`.
  preference: boolean,
  preferenceRank: Rank,
): ((
  views: readonly BoardStatus[],
  nowIso: string,
  all: readonly BoardStatus["plan"][],
  statesOnly?: boolean,
) => ReconcileResult) => {
  const opts = rf.forgeOpts(assetsRaw);
  return (views, nowIso, all, statesOnly = false) => {
    const vars = env.env ?? process.env,
      full = flags.has("--full"),
      raw = flags.get("--forge-repo");
    const explicitRaw = typeof raw === "string" && raw !== "" ? raw : undefined;
    const explicitForge = explicitRaw === undefined ? undefined : forgeRepo(explicitRaw);
    if (vars["AO_NO_DAEMON"] !== "1" && (vars["AO_FORGE_OBSERVER_CACHE"] ?? "") !== "")
      rf.deferNow("the forge observer cache needs Python");
    const fctx = { cwd: env.cwd, env: vars, assetsPath: env.assetsPath, exec: spawnUtf8Exec };
    const path = cachePath(fctx),
      instant = instantOf(nowIso, nowIso);
    const { wanted, byPlan } = boardRefs(views, folded, opts.batchSize);
    const sigRepos =
      explicitForge !== undefined
        ? [explicitForge]
        : [...new Set(views.map((v) => v.plan.repo).filter((r): r is string => r !== null))];
    const flowRecs = views.map((v) => ({
      plain: v.plan.head ?? [],
      span: [0, (v.plan.head ?? []).length] as readonly [number, number],
    }));
    if (preference && views.some((v) => v.rows.some((row) => row.needs === null && row.ref !== "")))
      rf.deferNow("board reconciliation of an invalid item row needs Python");
    const pre = admitCache(path, new Set([...wanted.keys(), ...sigRepos]));
    if (preference) {
      const observation = prepareForgeStates(fctx, wanted, opts, instant, pre);
      const out = summarizeViews(views, byPlan, observation.states, flags, pending);
      const read: ReconcileRead = {
        ctx: fctx,
        path,
        opts,
        at: instant,
        pre,
        observation,
        lagIdsByPlan: out.lagIdsByPlan,
        explicitRaw,
        explicitForge,
        flowRecs,
      };
      const prepared = preparePreference(read, views, preferenceRank, statesOnly);
      const { notes, flowLines, flowActions, proposal, commit, commitStates } = prepared;
      return {
        lagIdsByPlan: out.lagIdsByPlan,
        openDonePlans: out.openDonePlans,
        incompletePlans: out.incompletePlans,
        notes: [...(out.anyIncomplete ? [NOTE] : []), ...cap(out.openNotes, full), ...notes],
        flowLines,
        flowActions,
        proposal,
        commit,
        commitStates,
        nudges: undefined,
      };
    }
    wanted.forEach((numbers, repo) => {
      for (const n of numbers)
        if (createdMicros(rf.map(rf.map(pre.get(repo)).get(String(n))).get("created_at")) === null)
          rf.deferNow("a cached issue creation time needs Python");
    });
    const flow = rf.planFlow(fctx, pre, flowRecs, explicitRaw, instant.micros, opts);
    // Every query and date the report reads is admitted before the first write.
    const signatures =
      explicitForge === undefined ? undefined : readIssueSignatures(fctx, opts, sigRepos);
    admitQuietCandidates(assetsRaw, pre, signatures, views, opts.batchSize);
    const out = summarizeViews(
      views,
      byPlan,
      forgeStates(fctx, wanted, opts, instant),
      flags,
      pending,
    );
    const missing =
      signatures === undefined
        ? new Set<string>()
        : writeIssueSignatures(fctx, signatures, instant);
    rf.writeFlow(path, flow.entries, instant.micros);
    const quiet = quietLine(
      path,
      views,
      all,
      opts,
      instant.micros,
      explicitForge,
      out.lagIdsByPlan,
    );
    const claim = cmd(
      flags,
      ["board", "--nudge", "--reconcile", ...(full ? ["--full"] : [])],
      ["--plans-dir", "--assets", "--now", "--forge-repo"],
    );
    return {
      lagIdsByPlan: out.lagIdsByPlan,
      openDonePlans: out.openDonePlans,
      incompletePlans: out.incompletePlans,
      notes: [
        ...(out.anyIncomplete ? [NOTE] : []),
        ...cap(out.openNotes, full),
        ...[...missing].sort(byCode),
      ],
      flowLines: quiet === undefined ? flow.rendered.lines : [...flow.rendered.lines, quiet],
      flowActions: flow.rendered.actions,
      nudges:
        out.nudgeLines.length === 0
          ? undefined
          : { lines: cap(out.nudgeLines, full), action: `claim nudges with ${claim}` },
    };
  };
};
