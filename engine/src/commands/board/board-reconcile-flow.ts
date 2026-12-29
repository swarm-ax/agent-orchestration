// Live GitHub issue-flow fetch, cache write, and preflight for `board --reconcile`.
import { isWholeDecimal, preference } from "../../core/assets.ts";
import { probeGh } from "../landing/forge/gh-node.ts";
import { launchOf } from "../landing/forge/gh.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { lockedStamp } from "../plans/forge-cache.ts";
import { updateCache } from "../plans/forge-file.ts";
import { map, merged, type ForgeContext } from "../plans/forge-gh.ts";
import { Deferral } from "../shared/result.ts";
import * as flow from "./issue-flow.ts";

export { map, type ForgeContext };
export { DAY_MICROS, deferNow } from "./issue-flow.ts";

const KEY = "_board_issue_flow";
type Rec = { plain: readonly string[]; span: readonly [number, number] };

export function forgeOpts(raw: Parameters<typeof preference>[0] | undefined): {
  ttlSeconds: number;
  batchSize: number;
  timeoutSeconds: number;
  issueGrowthDays: number;
  blockingDays: number;
} {
  const n = (path: string, min: number, def: number): number => {
    const [sec = "", key = ""] = path.split(".");
    const g = raw === undefined ? undefined : preference(raw, sec);
    const v = raw === undefined ? undefined : preference(raw, path);
    if (g instanceof Map && isWholeDecimal(g, key)) return def;
    return typeof v === "number" && Number.isInteger(v) && v >= min && v <= 2 ** 31 - 1 ? v : def;
  };
  return {
    ttlSeconds: n("board.forge_cache_ttl_seconds", 0, 1800),
    batchSize: n("board.forge_batch_size", 1, 100),
    timeoutSeconds: n("board.forge_timeout_seconds", 1, 10),
    issueGrowthDays: n("board.issue_growth_days", 1, 3),
    blockingDays: n("backlog.blocking_window_days", 1, 14),
  };
}
export type ForgeOpts = ReturnType<typeof forgeOpts>;

const utcIso = (us: number): string =>
  `${new Date(Math.floor(us / 1000)).toISOString().slice(0, 19)}${us % 1e6 ? `.${String(((us % 1e6) + 1e6) % 1e6).padStart(6, "0")}` : ""}+00:00`;

function fetchFlow(ctx: ForgeContext, ms: number, repo: string, since: string, now: number) {
  const cmd = flow.githubCommand(repo, since);
  if (cmd === null) return undefined;
  const env: Record<string, string> = { GH_PROMPT_DISABLED: "1" };
  for (const [k, v] of Object.entries(ctx.env)) if (v !== undefined) env[k] = v;
  const [file = "gh", ...args] = cmd;
  if (launchOf(ctx.probe ?? probeGh, ctx.cwd, env["PATH"], file) !== "runs") return undefined;
  const out = ctx.exec({ file, args, cwd: ctx.cwd, env, timeoutMs: ms, input: new Uint8Array() });
  if (out.kind !== "exit" || out.status !== 0) return undefined;
  try {
    const stdout = new TextDecoder("utf-8", { fatal: true }).decode(out.stdout);
    return flow.summarizeIssueFlow(flow.githubIssuePages(stdout), now);
  } catch (error) {
    // A response only Python reads is not a failed fetch.
    if (error instanceof Deferral) throw error;
    return undefined;
  }
}

/** The flow section over the admitted snapshot `pre`, live fetches included. It writes nothing, so
 * every defer it can raise comes before the first write; `writeFlow` stores what it fetched. */
export function planFlow(
  ctx: ForgeContext,
  pre: PyObject,
  records: readonly Rec[],
  forgeRepo: string | undefined,
  now: number,
  opts: { ttlSeconds: number; timeoutSeconds: number; issueGrowthDays: number },
): { rendered: flow.BoardFlow; entries: Map<string, PyObject> } {
  const ts = utcIso(now);
  const entries = new Map<string, PyObject>();
  const rendered = flow.boardLines({
    assetsPath: ctx.assetsPath,
    cached: map(pre.get(KEY)),
    records,
    forgeRepo,
    now,
    issueGrowthDays: opts.issueGrowthDays,
    forgeCacheTtlSeconds: opts.ttlSeconds,
    reconcile: true,
    live: (repo, since, days) => {
      const s = fetchFlow(ctx, opts.timeoutSeconds * 1000, repo, since, now);
      if (opts.ttlSeconds > 0) {
        const entry = new Map<string, PyJson>();
        if (s === undefined) entry.set("failed", true).set("adapter", null);
        else entry.set("days", days).set("summary", s);
        entries.set(repo, entry.set("ts", ts));
      }
      return s;
    },
  });
  return { rendered, entries };
}

export function mergeFlow(
  latest: PyObject,
  entries: ReadonlyMap<string, PyObject>,
  now: number,
): PyObject {
  const flows = merged(map(latest.get(KEY)));
  const changed: string[] = [];
  entries.forEach((entry, repo) => {
    const at = lockedStamp(flows.get(repo));
    if (at !== null && at > now) return;
    flows.set(repo, entry);
    changed.push(repo);
  });
  return changed.length > 0 ? merged(latest, new Map<string, PyJson>([[KEY, flows]])) : latest;
}

export function writeFlow(
  cachePath: string,
  entries: ReadonlyMap<string, PyObject>,
  now: number,
): void {
  entries.forEach((entry, repo) => {
    updateCache(
      cachePath,
      () => undefined,
      (latest) => {
        const next = mergeFlow(latest, new Map([[repo, entry]]), now);
        return next === latest ? undefined : next;
      },
    );
  });
}
