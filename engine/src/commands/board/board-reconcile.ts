// `orch.py board --reconcile`: plan-ref states, signature reconciliation and live issue flow
// over `.forge-states.json`. Cache updates are staged until report admission.
import { dirname, join, resolve } from "node:path";

import { spawnUtf8Exec } from "../../core/git-text.ts";
import { CAP, more, shellQuote } from "../../supervision/text.ts";
import { admitCache, cachePath, instantOf, prepareForgeStates } from "../plans/forge-cache.ts";
import { analyze, collectBoardRows } from "../plans/item-sync-refs.ts";
import { forgeRepo } from "../plans/plan-fields.ts";
import * as rf from "./board-reconcile-flow.ts";
import { prepareReconciliation, type ReconcileRead } from "./board-reconcile-staged.ts";
import type { BoardStatus, Rank, ReconcileResult } from "./board-view.ts";
import { rankingRows } from "./extras-ledger.ts";

const NOTE = "forge reconciliation incomplete (unresolved refs or unavailable access)";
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
  const openNotes: string[] = [];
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
  }
  return { lagIdsByPlan, openDonePlans, incompletePlans, anyIncomplete, openNotes };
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
  env: {
    cwd: string;
    assetsPath: string;
    env?: NodeJS.ProcessEnv;
    saves: NonNullable<Parameters<typeof rankingRows>[2]>;
  },
  flags: Flags,
  assetsRaw: Parameters<typeof rf.forgeOpts>[0] | undefined,
  folded: Parameters<typeof collectBoardRows>[2],
  pending: string,
  rank: Rank,
): ((views: readonly BoardStatus[], nowIso: string, statesOnly?: boolean) => ReconcileResult) => {
  const opts = rf.forgeOpts(assetsRaw);
  return (views, nowIso, statesOnly = false) => {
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
    const flowRecs = views.map((v) => ({
      plain: v.plan.head ?? [],
      span: [0, (v.plan.head ?? []).length] as readonly [number, number],
    }));
    if (views.some((v) => v.rows.some((row) => row.needs === null && row.ref !== "")))
      rf.deferNow("board reconciliation of an invalid item row needs Python");
    const pre = admitCache(path, wanted.keys());
    const ledgerPath = join(dirname(resolve(env.cwd, env.assetsPath)), "ledger.jsonl");
    const ledger = statesOnly ? [] : rankingRows(ledgerPath, vars, env.saves);
    const observation = prepareForgeStates(fctx, wanted, opts, instant, pre);
    const out = summarizeViews(views, byPlan, observation.states, flags, pending);
    const read: ReconcileRead = {
      ctx: fctx,
      path,
      opts,
      at: instant,
      pre,
      wanted,
      observation,
      lagIdsByPlan: out.lagIdsByPlan,
      explicitRaw,
      explicitForge,
      flowRecs,
      assets: assetsRaw,
      ledger,
      claims: flags.has("--nudge"),
    };
    const prepared = prepareReconciliation(read, views, rank, statesOnly);
    const notesOf = (notes: readonly string[]): string[] => [
      ...(out.anyIncomplete ? [NOTE] : []),
      ...cap(out.openNotes, full),
      ...notes,
    ];
    return {
      lagIdsByPlan: out.lagIdsByPlan,
      openDonePlans: out.openDonePlans,
      incompletePlans: out.incompletePlans,
      notes: notesOf(prepared.notes),
      flowLines: prepared.flowLines,
      flowActions: prepared.flowActions,
      proposal: prepared.proposal,
      commitStates: prepared.commitStates,
      save: () => {
        const unsaved = prepared.save();
        return unsaved === undefined ? undefined : { ...unsaved, notes: notesOf(unsaved.notes) };
      },
    };
  };
};
