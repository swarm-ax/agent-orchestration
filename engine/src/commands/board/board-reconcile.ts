// `orch.py board --reconcile`: plan-ref states, signature reconciliation and live issue flow
// over `.forge-states.json`. Every defer runs before any forge call, lock or cache write.
import { spawnUtf8Exec } from "../../core/git-text.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { CAP, more, shellQuote, shown } from "../../supervision/text.ts";
import {
  admitCache,
  createdMicros,
  forgeStates,
  instantOf,
  lockedStamp,
} from "../plans/forge-cache.ts";
import { cachePath, readCache } from "../plans/forge-file.ts";
import { reconcileIssueSignatures } from "../plans/forge-reconcile.ts";
import { analyze, collectBoardRows } from "../plans/item-sync-refs.ts";
import { forgeRefs, forgeRepo } from "../plans/plan-fields.ts";
import * as rf from "./board-reconcile-flow.ts";
import type { BoardStatus, ReconcileResult } from "./board-view.ts";

const PRIO = pythonRegex(String.raw`^p[0-3]\Z`, "i");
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

/** `Backlog.quiet`: an open observation, dated up to now, on an issue older than the window. */
function isQuiet(entry: ReturnType<typeof rf.map>, now: number, days: number): boolean {
  if (entry.get("state") !== "open") return false;
  const created = createdMicros(entry.get("created_at")),
    read = lockedStamp(entry);
  if (read === null || read > now || typeof created !== "number") return false;
  return (now - created) / rf.DAY_MICROS >= days;
}

function quietLine(
  file: string,
  views: readonly BoardStatus[],
  opts: rf.ForgeOpts,
  now: number,
  target: string | undefined,
) {
  let cache;
  try {
    cache = readCache(file);
  } catch {
    return undefined;
  }
  const hits: [string, number, string][] = [],
    seen = new Set<string>();
  for (const v of views)
    for (const r of v.rows)
      if (r.group !== "done")
        for (const ref of forgeRefs(r.ref, v.plan.repo ?? undefined, opts.batchSize, true).refs) {
          if (seen.has(ref)) continue;
          seen.add(ref);
          const [repo = "", n = ""] = ref.split("#");
          const e = rf.map(rf.map(cache.get(repo)).get(n));
          if (target !== undefined && repo !== target) continue;
          if (!isQuiet(e, now, opts.blockingDays)) continue;
          const p = rf.map(e.get("priority_fields")).get("priority");
          hits.push([
            typeof p === "string" && PRIO.test(p) ? p.toUpperCase() : "P3",
            Number(n),
            repo,
          ]);
        }
  if (hits.length === 0) return undefined;
  hits.sort((a, b) => byCode(a[0], b[0]) || a[1] - b[1] || byCode(a[2], b[2]));
  return `quiet: ${hits
    .slice(0, 3)
    .map(([, n, r]) => `${r}#${n}`)
    .join(", ")}${hits.length > 3 ? ` (+${hits.length - 3} more)` : ""}`;
}

function summarizeViews(
  views: readonly BoardStatus[],
  byPlan: ReadonlyMap<string, ReturnType<typeof collectBoardRows>>,
  states: ReadonlyMap<string, "open" | "closed" | "merged">,
  flags: Flags,
  pending: string,
) {
  const lagIdsByPlan = new Map<string, Set<string>>(),
    openDonePlans = new Set<string>();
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
  return { lagIdsByPlan, openDonePlans, anyIncomplete, openNotes, nudgeLines };
}

export const makeBoardReconcile = (
  env: { cwd: string; assetsPath: string; env?: NodeJS.ProcessEnv },
  flags: Flags,
  nudgeExists: boolean,
  assetsRaw: Parameters<typeof rf.forgeOpts>[0] | undefined,
  folded: Parameters<typeof collectBoardRows>[2],
  pending: string,
): ((views: readonly BoardStatus[], nowIso: string) => ReconcileResult) => {
  const opts = rf.forgeOpts(assetsRaw);
  return (views, nowIso) => {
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
    const wanted = new Map<string, Set<number>>(),
      byPlan = new Map<string, ReturnType<typeof collectBoardRows>>();
    for (const v of views)
      byPlan.set(
        v.plan.slug,
        collectBoardRows(
          v.rows.map(({ id, state, ref }) => ({ id, state, ref })),
          v.plan.repo ?? undefined,
          folded,
          opts.batchSize,
          wanted,
        ),
      );
    const sigRepos =
      explicitForge !== undefined
        ? [explicitForge]
        : [...new Set(views.map((v) => v.plan.repo).filter((r): r is string => r !== null))];
    const flowRecs = views.map((v) => ({
      plain: v.plan.head ?? [],
      span: [0, (v.plan.head ?? []).length] as readonly [number, number],
    }));
    const pre = admitCache(path, new Set([...wanted.keys(), ...sigRepos]));
    wanted.forEach((numbers, repo) => {
      for (const n of numbers)
        if (createdMicros(rf.map(rf.map(pre.get(repo)).get(String(n))).get("created_at")) === null)
          rf.deferNow("a cached issue creation time needs Python");
    });
    if (nudgeExists && views.some((v) => v.plan.owner !== null))
      rf.deferNow("nudge state needs Python");
    const flow = rf.planFlow(fctx, pre, flowRecs, explicitRaw, instant.micros, opts);
    const out = summarizeViews(
      views,
      byPlan,
      forgeStates(fctx, wanted, opts, instant),
      flags,
      pending,
    );
    const missing =
      explicitForge !== undefined
        ? reconcileIssueSignatures(fctx, opts, instant, sigRepos)
        : new Set<string>();
    rf.writeFlow(path, flow.entries, instant.micros);
    const quiet = quietLine(path, views, opts, instant.micros, explicitForge);
    const claim = cmd(
      flags,
      ["board", "--nudge", "--reconcile", ...(full ? ["--full"] : [])],
      ["--plans-dir", "--assets", "--now", "--forge-repo"],
    );
    return {
      lagIdsByPlan: out.lagIdsByPlan,
      openDonePlans: out.openDonePlans,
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
