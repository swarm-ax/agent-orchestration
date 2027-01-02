// `orch.py board --reconcile`: effect-free admission followed by Python's four sequential phases:
// 1. plan `_forge_states`, 2. ledger `_forge_states`, 3. per-repo `reconcile_issue_signatures`,
// 4. ranking from final disk cache, 5. best-effort `_board_issue_flow`.
import { spawnUtf8Exec } from "../../core/git-text.ts";
import { CAP, more, shellQuote, shown } from "../../supervision/text.ts";
import { admitCache, cachePath, forgeStates, instantOf } from "../plans/forge-cache.ts";
import { reconcileIssueSignatures } from "../plans/forge-reconcile.ts";
import { analyze, collectBoardRows } from "../plans/item-sync-refs.ts";
import { forgeRepo } from "../plans/plan-fields.ts";
import * as rf from "./board-reconcile-flow.ts";
import { ledgerReconcile, missingLedgerIssues } from "./board-reconcile-ledger.ts";
import type { BoardStatus, Rank, ReconcileResult } from "./board-view.ts";
import { forgeCacheBytes, readBoardLedger } from "./extras-ledger.ts";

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

function explicitRepo(raw: string | true | undefined): {
  raw: string | undefined;
  forge: string | undefined;
} {
  const explicitRaw = typeof raw === "string" && raw !== "" ? raw : undefined;
  const explicitForge = explicitRaw === undefined ? undefined : forgeRepo(explicitRaw);
  if (explicitRaw !== undefined && explicitForge === undefined)
    rf.deferNow("board forge repository needs Python");
  return { raw: explicitRaw, forge: explicitForge };
}

function admitRun(
  env: Parameters<typeof readBoardLedger>[0],
  vars: NodeJS.ProcessEnv,
  views: readonly BoardStatus[],
  assetsRaw: Parameters<typeof rf.forgeOpts>[0] | undefined,
  path: string,
  wanted: ReadonlyMap<string, ReadonlySet<number>>,
  explicitForge: string | undefined,
  instant: ReturnType<typeof instantOf>,
  opts: ReturnType<typeof rf.forgeOpts>,
  preference: boolean,
  statesOnly: boolean,
  rank: Rank,
) {
  if (vars["AO_NO_DAEMON"] !== "1" && (vars["AO_FORGE_OBSERVER_CACHE"] ?? "") !== "")
    rf.deferNow("the forge observer cache needs Python");
  if (preference && views.some((v) => v.rows.some((row) => row.needs === null && row.ref !== "")))
    rf.deferNow("board reconciliation of an invalid item row needs Python");
  const planRepos = views.map((v) => v.plan.repo).filter((r): r is string => r !== null);
  const plans = views.map((v) => v.plan);
  admitCache(path, new Set([...wanted.keys(), ...planRepos]));
  const rows = statesOnly ? [] : readBoardLedger(env, vars);
  const ledgerPlan = statesOnly
    ? { wanted: new Map<string, Set<number>>(), signatures: [], oldest: undefined }
    : ledgerReconcile(rows, assetsRaw, planRepos, explicitForge, instant);
  const needsLock =
    wanted.size > 0 ||
    explicitForge !== undefined ||
    ledgerPlan.wanted.size > 0 ||
    ledgerPlan.signatures.length > 0;
  if (opts.ttlSeconds > 0 && needsLock) rf.admitForgeLock(path + ".lock.sqlite");
  if (!statesOnly)
    rank(plans, instant.iso, forgeCacheBytes(path) ?? new Uint8Array(), undefined, rows);
  return { plans, rows, ledgerPlan };
}

export const makeBoardReconcile = (
  env: Parameters<typeof readBoardLedger>[0] & { env?: NodeJS.ProcessEnv },
  flags: Flags,
  assetsRaw: Parameters<typeof rf.forgeOpts>[0] | undefined,
  folded: Parameters<typeof collectBoardRows>[2],
  pending: string,
  preference: boolean,
  rank: Rank,
): ((
  views: readonly BoardStatus[],
  nowIso: string,
  all: readonly BoardStatus["plan"][],
  statesOnly?: boolean,
) => ReconcileResult) => {
  const opts = rf.forgeOpts(assetsRaw);
  return (views, nowIso, _all, statesOnly = false) => {
    const vars = env.env ?? process.env,
      full = flags.has("--full"),
      explicit = explicitRepo(flags.get("--forge-repo"));
    const fctx = { cwd: env.cwd, env: vars, assetsPath: env.assetsPath, exec: spawnUtf8Exec };
    const path = cachePath(fctx),
      instant = instantOf(nowIso, nowIso);
    const { wanted, byPlan } = boardRefs(views, folded, opts.batchSize);
    // Phase 0: effect-free admission before Phase 1 touches the cache or lock.
    const { plans, rows, ledgerPlan } = admitRun(
      env,
      vars,
      views,
      assetsRaw,
      path,
      wanted,
      explicit.forge,
      instant,
      opts,
      preference,
      statesOnly,
      rank,
    );
    // Phase 1 (`orch_board.py:463`): plan `_forge_states`.
    if (opts.ttlSeconds > 0 && wanted.size > 0) rf.saveCacheBestEffort(path, () => undefined);
    const out = summarizeViews(
      views,
      byPlan,
      forgeStates(fctx, wanted, opts, instant, true),
      flags,
      pending,
    );
    const base = {
      lagIdsByPlan: out.lagIdsByPlan,
      openDonePlans: out.openDonePlans,
      incompletePlans: out.incompletePlans,
    };
    if (statesOnly)
      return { ...base, notes: [], flowLines: [], flowActions: [], nudges: undefined };
    // Phase 2 (`orch_backlog_board.py:89`): independent ledger `_forge_states` from disk.
    const ledgerNotes = missingLedgerIssues(
      ledgerPlan.wanted,
      forgeStates(fctx, ledgerPlan.wanted, opts, instant, true),
    );
    // Phase 3 (`orch_item_refs.py:340`): per-repo `reconcile_issue_signatures`.
    const sigNotes = reconcileIssueSignatures(
      fctx,
      opts,
      ledgerPlan.signatures,
      instant,
      ledgerPlan.oldest,
    );
    // Ranking (`orch_backlog_board.py:99`): read final cache from disk.
    const ranking = rank(
      plans,
      instant.iso,
      forgeCacheBytes(path) ?? new Uint8Array(),
      out.lagIdsByPlan,
      rows,
    );
    // Phase 4 (`orch_issue_flow.py`): best-effort live issue flow, never emits signature notes.
    const flowRecs = views.map((v) => ({
      plain: v.plan.head ?? [],
      span: [0, (v.plan.head ?? []).length] as readonly [number, number],
    }));
    const flow = rf.reconcileFlow(fctx, path, flowRecs, explicit.raw, instant.micros, opts);
    const claim = cmd(
      flags,
      ["board", "--nudge", "--reconcile", ...(full ? ["--full"] : [])],
      ["--plans-dir", "--assets", "--now", "--forge-repo"],
    );
    return {
      ...base,
      notes: [
        ...(out.anyIncomplete ? [NOTE] : []),
        ...cap(out.openNotes, full),
        ...[...sigNotes].sort(byCode),
        ...ledgerNotes,
      ],
      flowLines: [...flow.lines, ...ranking.lines],
      flowActions: flow.actions,
      proposal: ranking.proposal,
      nudges:
        out.nudgeLines.length === 0
          ? undefined
          : { lines: cap(out.nudgeLines, full), action: `claim nudges with ${claim}` },
    };
  };
};
