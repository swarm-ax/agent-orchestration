import type { YamlMap } from "../../core/yaml.ts";
import { pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow, deferralReason } from "../shared/result.ts";
import { createAliasCoordinator, formatPrepDefer, realClaudeAccount } from "./probe-aliases.ts";
import type { ProbeSample, ProbeTarget } from "./probe-barrier.ts";
import * as h from "./probe-live-args.ts";
import type { ProbeNow } from "./probe-sample-helpers.ts";
import { prepareAntigravity } from "./probe-sampler-antigravity.ts";
import { prepareClaudePlan, type ClaudeAccount } from "./probe-sampler-claude.ts";
import type { AssetsFileOps } from "./transaction.ts";

type Context = h.ProbeSamplerContext & {
  cwd: string;
  home: string;
  env: h.Env;
  now: ProbeNow;
  ops: AssetsFileOps;
  catalog: YamlMap;
  p: h.ParsedLiveProbe;
  raw?: string;
};

function resolveClaudeAccount(cfg: h.ProbeRecord, c: Context): ClaudeAccount {
  const dir = cfg.config_dir;
  if (dir !== undefined && typeof dir !== "string") deferNow("unknown probe account");
  const fallback = h.has(c.env.CLAUDE_CONFIG_DIR) ? c.env.CLAUDE_CONFIG_DIR : "~/.claude";
  const raw = h.has(dir) ? dir : fallback;
  const shown = h.expandUser(raw, c.home);
  if (shown.includes("\0")) deferNow("unknown probe identity");
  // Keep `open` unnormalized so POSIX follows symlinks before `..`, matching Python.
  const open = pyJoin(c.cwd, shown);
  return { shown, open, lexical: pyNormpath(open), real: realClaudeAccount(open, c.ops) };
}

function identity(
  kind: string,
  cfg: h.ProbeRecord,
  c: Context,
  account: ClaudeAccount | undefined,
): string {
  if (cfg.group !== undefined && typeof cfg.group !== "string") deferNow("unknown probe identity");
  if (account !== undefined) return JSON.stringify([kind, realClaudeAccount(account.open, c.ops)]);
  const claude = kind === "claude";
  const dir = claude ? cfg.config_dir : cfg.home;
  if (dir !== undefined && typeof dir !== "string") deferNow("unknown probe account");
  const fallback = claude
    ? h.has(c.env.CLAUDE_CONFIG_DIR)
      ? c.env.CLAUDE_CONFIG_DIR
      : "~/.claude"
    : c.home;
  const path = h.expandUser(h.has(dir) ? dir : fallback, c.home);
  if (path.includes("\0") || path.split("/").includes("..")) deferNow("unknown probe identity");
  const open = h.callerPath(c.cwd, path);
  const resolved = h.resolveProbeTarget(open, c.ops, "unknown probe identity");
  if (kind === "antigravity") {
    const group = typeof cfg.group === "string" ? cfg.group.toLowerCase() : "";
    return JSON.stringify([kind, resolved, group]);
  }
  return JSON.stringify([kind, resolved]);
}

function prepareSampler(
  kind: string,
  cfg: h.ProbeRecord,
  c: Context,
  context: h.ProbeSamplerContext,
  supplied: h.ProbeSamplers | undefined,
  local: h.ProbeSamplers,
  account: ClaudeAccount | undefined,
) {
  if (supplied === undefined) {
    if (kind === "claude" && account !== undefined) {
      const { plan, tokenDigest, verifyToken, windowKeyOrders } = prepareClaudePlan(
        cfg,
        c.now,
        context,
        {
          env: c.env,
          account,
          verifyIdentity: () => realClaudeAccount(account.open, c.ops) === account.real,
        },
      );
      return {
        live: typeof plan === "function",
        reserve: true,
        isPublicClaude: true,
        tokenDigest,
        verifyToken,
        effectiveKey: undefined as string | undefined,
        windowKeyOrders,
        sample: typeof plan === "function" ? plan : () => plan,
      };
    }
    if (kind === "antigravity") {
      const agy = prepareAntigravity(cfg, {
        cwd: c.cwd,
        env: c.env,
        catalog: h.yamlToPlain(c.catalog),
      });
      return {
        live: agy.installed,
        reserve: agy.installed,
        isPublicClaude: false,
        tokenDigest: undefined as string | undefined,
        verifyToken: undefined as (() => string | undefined) | undefined,
        effectiveKey: agy.effectiveKey,
        windowKeyOrders: undefined as
          | (() => readonly (readonly string[])[] | undefined)
          | undefined,
        sample: () => agy.sample(c.now),
      };
    }
  }
  const fn = Object.hasOwn(local, kind) ? local[kind] : undefined;
  if (!fn) return undefined;
  const live = kind !== "codex" && Object.hasOwn(supplied ?? {}, kind);
  return {
    live,
    reserve: live,
    isPublicClaude: false,
    tokenDigest: undefined as string | undefined,
    verifyToken: undefined as (() => string | undefined) | undefined,
    effectiveKey: undefined as string | undefined,
    windowKeyOrders: undefined as (() => readonly (readonly string[])[] | undefined) | undefined,
    sample: () => fn(cfg, c.now, context),
  };
}

type PreparedPlan = NonNullable<ReturnType<typeof prepareSampler>>;

function wrapPlan(
  pid: string,
  kind: string,
  cfg: h.ProbeRecord,
  c: Context,
  account: ClaudeAccount | undefined,
  plan: PreparedPlan,
  aliases: ReturnType<typeof createAliasCoordinator>,
): () => ProbeTarget {
  const run = (): ProbeSample => {
    const out = plan.sample();
    const orders = plan.windowKeyOrders?.();
    return out.ok
      ? {
          kind: "verified",
          pid,
          cfg,
          result: out.result,
          ...(orders === undefined ? {} : { windowKeyOrders: orders }),
        }
      : { kind: "unverified", pid, text: out.error };
  };
  // Even a cached Claude reading reserves the account for this batch.
  if (cfg.group !== undefined && typeof cfg.group !== "string") deferNow("unknown probe identity");
  if (!plan.reserve) return () => ({ kind: "local", sample: run() });
  const key =
    account?.real !== undefined
      ? JSON.stringify([kind, account.real])
      : identity(kind, cfg, c, account);
  const verifyIdentity = () => identity(kind, cfg, c, account);
  const slot = aliases.register({
    pid,
    kind,
    key,
    cfg,
    live: plan.live,
    isPublicClaude: plan.isPublicClaude,
    tokenDigest: plan.tokenDigest,
    verifyToken: plan.verifyToken,
    effectiveKey: plan.effectiveKey,
    verifyIdentity,
    run,
  });
  if (slot !== undefined)
    return () => ({ kind: "live", pid, identity: { kind: "known", key }, run: slot.run });
  return () => {
    if (verifyIdentity() !== key) deferNow("probe account changed");
    if (plan.verifyToken !== undefined && plan.verifyToken() !== plan.tokenDigest)
      deferNow("probe account changed");
    return { kind: "local", sample: run() };
  };
}

export function prepareTargets(
  targets: readonly YamlMap[],
  c: Context,
  /** Injected samplers; `undefined` on the public route, the only one that may use provider transports. */
  supplied: h.ProbeSamplers | undefined,
  local: h.ProbeSamplers,
): ProbeTarget[] {
  const assetsPath = c.raw ?? "assets.yaml";
  const allIds = targets.map((row) => h.strOf(row, "id")).filter(h.has);
  const seenByReal = new Map<string, string>();
  const aliases = createAliasCoordinator({ assetsPath, supplied: supplied !== undefined });
  const context: h.ProbeSamplerContext = {
    cwd: c.cwd,
    cacheDir: c.cacheDir,
    cacheTtl: c.cacheTtl,
    fresh: c.fresh,
  };
  const plans = targets.map((row): (() => ProbeTarget) => {
    const pid = h.strOf(row, "id");
    if (!h.has(pid)) deferNow("missing probe id");
    const otherPid = allIds.find((id) => id !== pid);
    let realHint: string | undefined;
    try {
      const cfg = h.inferProbe(row);
      if (!cfg) return () => ({ kind: "local", sample: { kind: "manual", pid } });
      const kind = cfg["kind"];
      if (typeof kind !== "string") deferNow("invalid probe kind");
      const account =
        kind === "claude" && supplied === undefined ? resolveClaudeAccount(cfg, c) : undefined;
      if (account?.real !== undefined) {
        realHint = account.real;
        if (!seenByReal.has(account.real)) seenByReal.set(account.real, pid);
      }
      const plan = prepareSampler(kind, cfg, c, context, supplied, local, account);
      if (plan !== undefined) return wrapPlan(pid, kind, cfg, c, account, plan, aliases);
      if (h.BUILTIN.has(kind)) deferNow(`sampler '${kind}'`);
      return () => ({
        kind: "local",
        sample: { kind: "unverified", pid, text: `unverified (unknown probe kind ${kind})` },
      });
    } catch (error) {
      const reason = deferralReason(error);
      if (reason === undefined) throw error;
      const conflictingPid = realHint === undefined ? undefined : seenByReal.get(realHint);
      return deferNow(formatPrepDefer(reason, pid, assetsPath, otherPid, conflictingPid));
    }
  });
  return plans.map((plan) => plan());
}
