import { dirname, join } from "node:path";

import type { YamlMap } from "../../core/yaml.ts";
import type { Now } from "../../reviewer-selection/quota.ts";
import { deferNow, handled, type CommandResult } from "../shared/result.ts";
import { resolvePoolId } from "./admit.ts";
import { followupSummary, isExpired } from "./followups-read.ts";
import {
  formatProbeOutput,
  inferProbe,
  seedDefaultProviders,
  type Env,
  type EnvProbes,
  type ParsedLiveProbe,
  type ProbeEmit,
} from "./probe-live-args.ts";
import { environmentProbes, fastTierLines, type fastTierReport } from "./probe-live-defaults.ts";
import { has, strOf } from "./probe-merge.ts";

type Scope = {
  p: ParsedLiveProbe;
  harness: string | undefined;
  providerIds: ReadonlySet<string> | undefined;
  nowIso: string;
  now: Now;
  raw: string;
};

function discovered(a: YamlMap, offers: readonly string[]): Set<string> {
  return new Set(
    offers.flatMap((pair) => {
      const cut = pair.indexOf(":");
      return cut < 0 ? [] : [resolvePoolId(a, pair.slice(0, cut))];
    }),
  );
}

// Python filters expiry clearing by discovery before narrowing sampling to --provider.
export function visible(a: YamlMap, pools: YamlMap[], scope: Scope): YamlMap[] {
  const { providerIds } = scope;
  const ps =
    providerIds === undefined ? pools : pools.filter((x) => providerIds.has(strOf(x, "id") ?? ""));
  if (scope.p.discovery.pairs !== undefined) {
    const ids = discovered(a, scope.p.discovery.pairs);
    return ps.filter((x) => ids.has(strOf(x, "id") ?? ""));
  }
  return scope.providerIds === undefined && scope.harness === "codex"
    ? ps.filter((x) => inferProbe(x)?.["kind"] === "codex")
    : ps;
}

export function resolveTargets(
  pre: Scope & { a: YamlMap; env: Env; home: string; cwd: string; existed: boolean },
  configured: YamlMap[],
  o?: Partial<EnvProbes>,
): { ps: YamlMap[]; targets: YamlMap[] } {
  const { a, env, home, existed, p } = pre;
  const fallback = environmentProbes(env, pre.cwd);
  const probes: EnvProbes = {
    dirExists: o?.dirExists ?? fallback.dirExists,
    fileExists: o?.fileExists ?? fallback.fileExists,
    hasAgy: o?.hasAgy ?? fallback.hasAgy,
  };
  const ps = visible(a, existed ? configured : seedDefaultProviders(env, home, probes), pre);
  if (!has(p.provider)) return { ps, targets: ps };
  const tid = resolvePoolId(a, p.provider);
  const targets = ps.filter((x) => strOf(x, "id") === tid);
  if (
    targets.length ||
    (pre.providerIds !== undefined && !pre.providerIds.has(tid)) ||
    (p.discovery.pairs && !discovered(a, p.discovery.pairs).has(tid))
  )
    return { ps, targets };
  const pool: YamlMap = new Map([["id", tid]]);
  if (pre.harness !== "codex" || inferProbe(pool)?.["kind"] === "codex") targets.push(pool);
  return { ps, targets };
}

type Summary = { lines: string[]; holds: string[]; count: number };

export function probeFollowups(a: YamlMap, st: Scope): Summary {
  const offers = st.p.discovery.pairs;
  const items = a.get("followups");
  if (offers === undefined || offers.length === 0 || !Array.isArray(items) || !items.length)
    return { lines: [], holds: [], count: 0 };
  const active = items.filter(
    (entry): entry is YamlMap =>
      entry instanceof Map && !isExpired(entry, a, st.now.ms, st.harness),
  );
  try {
    return followupSummary(a, active, st.now, {
      args: {
        vals: new Map([["--available", offers.join(",")]]),
        flags: new Set(st.p.full ? ["--due", "--full"] : ["--due"]),
      },
      harness: st.harness,
      available: offers,
      assetsPath: st.raw,
      catalog: st.p.catalog ?? "",
      plans: join(dirname(st.raw), "plans"),
      nowMs: st.now.ms,
      nowIso: st.nowIso,
    });
  } catch {
    deferNow("probe follow-ups need Python");
  }
}

const TALLY = ["ok", "low", "exhausted", "unverified"] as const;
function decision(tally: Record<string, number>, unsaved: boolean, summary: Summary): string {
  const parts = TALLY.filter((k) => (tally[k] ?? 0) > 0).map((k) => `${String(tally[k])} ${k}`);
  const n = TALLY.reduce((acc, k) => acc + (tally[k] ?? 0), 0);
  const head =
    n > 0 ? `probed ${n} provider(s) (${parts.join(", ")}); ` : "no provider was probed; ";
  const result = `${head}${unsaved ? "results not saved (no assets file): offer probe --init to the user, then run select" : "run select to apply them"}`;
  const { holds, count } = summary;
  const due = count ? [result, `${count} follow-up(s) due above`] : holds.length ? [] : [result];
  return [...holds, ...due].join("; ");
}

export function renderProbe(
  {
    worst,
    summary,
    tally,
    fastTier,
  }: {
    worst: number;
    summary: Summary;
    tally: Record<string, number>;
    fastTier: ReturnType<typeof fastTierReport>;
  },
  emits: readonly ProbeEmit[],
  evidence: readonly string[],
  {
    full,
    given,
    unsaved,
    note,
  }: { full: boolean; given: string; unsaved: boolean; note: string | undefined },
): CommandResult {
  return handled(worst, [
    ...(unsaved
      ? [
          `[note] no assets file at ${given}: probing with defaults without saving (pass --init to create it)`,
        ]
      : []),
    ...(note === undefined ? [] : [note]),
    ...formatProbeOutput(emits, full),
    ...evidence,
    ...summary.lines,
    ...fastTierLines(fastTier, decision(tally, unsaved, summary), full),
  ]);
}
