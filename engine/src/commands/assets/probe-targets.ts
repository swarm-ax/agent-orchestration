import type { YamlMap } from "../../core/yaml.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow, deferralReason } from "../shared/result.ts";
import type { ProbeSample, ProbeTarget } from "./probe-barrier.ts";
import * as h from "./probe-live-args.ts";
import type { ProbeNow } from "./probe-sample-helpers.ts";
import { prepareAntigravity } from "./probe-sampler-antigravity.ts";
import { prepareClaude, type ClaudeAccount } from "./probe-sampler-claude.ts";
import type { AssetsFileOps } from "./transaction.ts";

type Context = h.ProbeSamplerContext & {
  cwd: string;
  home: string;
  env: h.Env;
  now: ProbeNow;
  ops: AssetsFileOps;
  catalog: YamlMap;
  p: h.ParsedLiveProbe;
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
  return { shown, open, lexical: pyNormpath(open) };
}

const stepPath = (base: string, name: string): string =>
  name === ".."
    ? base.slice(0, base.lastIndexOf("/")) || "/"
    : base === "/"
      ? `/${name}`
      : `${base}/${name}`;

// Resolve symlinks before `..` like POSIX realpath, allowing directory-style trailing `/` targets.
function realClaudeAccount(open: string, ops: AssetsFileOps): string {
  const queue = open.split("/").reverse();
  let current = open.startsWith("/") ? "/" : ops.realpathCwd();
  let hops = 0;
  let requireDir = open.endsWith("/");
  try {
    while (queue.length > 0) {
      const part = queue.pop();
      if (part === undefined || part === "" || part === ".") continue;
      if (part === "..") {
        current = stepPath(current, "..");
        continue;
      }
      const next = stepPath(current, part);
      const info = ops.lstat(next);
      if (info === undefined || !info.isSymbolicLink) {
        current = next;
        continue;
      }
      if (++hops > 40) deferNow("unknown probe identity");
      const target = ops.readlink(next);
      if (queue.length === 0 && target.endsWith("/")) requireDir = true;
      if (target.startsWith("/")) current = "/";
      for (const seg of target.split("/").reverse()) queue.push(seg);
    }
    if (current.includes("\ufffd") || (requireDir && ops.lstat(current)?.isFile === true))
      deferNow("unknown probe identity");
    return current;
  } catch (error) {
    if (deferralReason(error) !== undefined) throw error;
    return deferNow("unknown probe identity");
  }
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
  return JSON.stringify([kind, h.resolveProbeTarget(open, c.ops, "unknown probe identity")]);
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
  if (supplied === undefined && !c.p.capabilities) {
    if (kind === "claude" && account !== undefined) {
      const plan = prepareClaude(cfg, c.now, context, { env: c.env, account });
      return typeof plan === "function"
        ? { live: true, reserve: true, sample: plan }
        : { live: false, reserve: true, sample: () => plan };
    }
    if (kind === "antigravity") {
      const agy = prepareAntigravity(cfg, {
        cwd: c.cwd,
        env: c.env,
        catalog: h.yamlToPlain(c.catalog),
      });
      return { live: agy.installed, reserve: agy.installed, sample: () => agy.sample(c.now) };
    }
  }
  const fn = Object.hasOwn(local, kind) ? local[kind] : undefined;
  if (!fn) return undefined;
  const live = kind !== "codex" && Object.hasOwn(supplied ?? {}, kind);
  return { live, reserve: live, sample: () => fn(cfg, c.now, context) };
}

export function prepareTargets(
  targets: readonly YamlMap[],
  c: Context,
  /** Injected samplers; `undefined` on the public route, the only one that may use provider transports. */
  supplied: h.ProbeSamplers | undefined,
  local: h.ProbeSamplers,
): ProbeTarget[] {
  const accounts = new Set<string>();
  const context: h.ProbeSamplerContext = {
    cwd: c.cwd,
    cacheDir: c.cacheDir,
    cacheTtl: c.cacheTtl,
    fresh: c.fresh,
  };
  const plans = targets.map((row): (() => ProbeTarget) => {
    const pid = h.strOf(row, "id");
    if (!h.has(pid)) deferNow("missing probe id");
    const cfg = h.inferProbe(row);
    if (!cfg) return () => ({ kind: "local", sample: { kind: "manual", pid } });
    const kind = cfg["kind"];
    if (typeof kind !== "string") deferNow("invalid probe kind");
    const account =
      kind === "claude" && supplied === undefined && !c.p.capabilities
        ? resolveClaudeAccount(cfg, c)
        : undefined;
    const plan = prepareSampler(kind, cfg, c, context, supplied, local, account);
    if (plan === undefined) {
      if (h.BUILTIN.has(kind)) deferNow(`sampler '${kind}'`);
      return () => ({
        kind: "local",
        sample: { kind: "unverified", pid, text: `unverified (unknown probe kind ${kind})` },
      });
    }
    const run = (): ProbeSample => {
      const out = plan.sample();
      return out.ok
        ? { kind: "verified", pid, cfg, result: out.result }
        : { kind: "unverified", pid, text: out.error };
    };
    // Even a cached Claude reading reserves the account for this batch.
    if (!plan.reserve) return () => ({ kind: "local", sample: run() });
    const key = identity(kind, cfg, c, account);
    if (accounts.has(key)) deferNow("overlapping probe accounts");
    accounts.add(key);
    if (!plan.live) return () => ({ kind: "local", sample: run() });
    const attempt = () => {
      if (identity(kind, cfg, c, account) !== key) deferNow("probe account changed");
      // Marked before the request: from here the write guard bars Python and a second sampler.
      markWrite();
      return run();
    };
    return () => ({ kind: "live", pid, identity: { kind: "known", key }, run: attempt });
  });
  return plans.map((plan) => plan());
}
