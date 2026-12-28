// Live GitHub issue-flow fetch, cache write, and preflight for `board --reconcile`.
import { resolve } from "node:path";

import { isWholeDecimal, preference } from "../../core/assets.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { probeGh } from "../landing/forge/gh-node.ts";
import { launchOf } from "../landing/forge/gh.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
import { lockedStamp } from "../plans/forge-cache.ts";
import { updateCache } from "../plans/forge-file.ts";
import { map, merged, type ForgeContext } from "../plans/forge-gh.ts";
import * as flow from "./issue-flow.ts";

export { map, type ForgeContext };
export { DAY_MICROS, deferNow, stampMicros } from "./issue-flow.ts";

const KEY = "_board_issue_flow";
const WIDE = pythonRegex(String.raw`[\x85\xa0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000]`);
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

export function preflightFlow(
  records: readonly Rec[],
  pre: PyObject,
  forgeRepo: string | undefined,
  now: number,
  growthDays: number,
): void {
  if (records.some((r) => r.plain.some((l) => WIDE.test(l))))
    flow.deferNow("non-ASCII space in a plan header");
  const ord = Math.max(
    1,
    Math.floor(now / flow.DAY_MICROS) + flow.EPOCH_ORDINAL - Math.max(7, growthDays),
  );
  const since = new Date((ord - flow.EPOCH_ORDINAL) * 86_400_000).toISOString().slice(0, 10);
  const flows = map(pre.get(KEY));
  for (const r of flow.issueFlowRepositories({ forgeRepo, records })) {
    flow.stampMicros(map(flows.get(r)).get("ts"));
    flow.manualLine(r, since);
  }
}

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
  } catch {
    return undefined;
  }
}

export function runLiveFlow(
  ctx: ForgeContext,
  cachePath: string,
  records: readonly Rec[],
  forgeRepo: string | undefined,
  now: number,
  opts: { ttlSeconds: number; timeoutSeconds: number; issueGrowthDays: number },
): flow.BoardFlow {
  const ts = utcIso(now);
  return flow.boardLines({
    assetsPath: resolve(ctx.cwd, ctx.assetsPath),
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
        entry.set("ts", ts);
        updateCache(
          cachePath,
          () => undefined,
          (latest) => {
            const flows = merged(map(latest.get(KEY)));
            const at = lockedStamp(flows.get(repo));
            if (at !== null && at > now) return undefined;
            flows.set(repo, entry);
            return merged(latest, new Map<string, PyJson>([[KEY, flows]]));
          },
        );
      }
      return s;
    },
  });
}
