import type { YamlMap } from "../../core/yaml.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { deferNow } from "../shared/result.ts";
import type { ProbeSample, ProbeTarget } from "./probe-barrier.ts";
import * as h from "./probe-live-args.ts";
import type { ProbeNow } from "./probe-sample-helpers.ts";
import { prepareAntigravity } from "./probe-sampler-antigravity.ts";
import { resolveAssetsTarget, type AssetsFileOps } from "./transaction.ts";

type Context = h.ProbeSamplerContext & {
  cwd: string;
  home: string;
  env: h.Env;
  now: ProbeNow;
  ops: AssetsFileOps;
  catalog: YamlMap;
  p: Pick<h.ParsedLiveProbe, "capabilities">;
};

function identity(kind: string, cfg: h.ProbeRecord, c: Context): string {
  const claude = kind === "claude";
  const dir = claude ? cfg.config_dir : cfg.home;
  if (dir !== undefined && typeof dir !== "string") deferNow("unknown probe account");
  const fallback = claude
    ? h.has(c.env.CLAUDE_CONFIG_DIR)
      ? c.env.CLAUDE_CONFIG_DIR
      : "~/.claude"
    : c.home;
  const path = h.expandUser(h.has(dir) ? dir : fallback, c.home);
  if (
    path.includes("\0") ||
    path.split("/").includes("..") ||
    (cfg.group !== undefined && typeof cfg.group !== "string")
  )
    deferNow("unknown probe identity");
  return JSON.stringify([kind, resolveAssetsTarget(h.callerPath(c.cwd, path), c.ops)]);
}

export function prepareTargets(
  targets: readonly YamlMap[],
  c: Context,
  /** Injected samplers; `undefined` on the public route, the only one that may run agy. */
  supplied: h.ProbeSamplers | undefined,
  local: h.ProbeSamplers,
): ProbeTarget[] {
  const accounts = new Set<string>();
  const { cwd, cacheDir, cacheTtl, fresh } = c;
  const context = { cwd, cacheDir, cacheTtl, fresh };
  const plans = targets.map((row): (() => ProbeTarget) => {
    const pid = h.strOf(row, "id");
    if (!h.has(pid)) deferNow("missing probe id");
    const cfg = h.inferProbe(row);
    if (!cfg) return () => ({ kind: "local", sample: { kind: "manual", pid } });
    const kind = cfg["kind"];
    if (typeof kind !== "string") deferNow("invalid probe kind");
    const fn = Object.hasOwn(local, kind) ? local[kind] : undefined;
    const agy =
      kind === "antigravity" && supplied === undefined && !c.p.capabilities
        ? prepareAntigravity(cfg, { cwd: c.cwd, env: c.env, catalog: h.yamlToPlain(c.catalog) })
        : undefined;
    const sample = agy?.sample ?? (fn && ((now) => fn(cfg, now, context)));
    if (sample === undefined) {
      if (h.BUILTIN.has(kind)) deferNow(`sampler '${kind}'`);
      return () => ({
        kind: "local",
        sample: { kind: "unverified", pid, text: `unverified (unknown probe kind ${kind})` },
      });
    }
    const run = (): ProbeSample => {
      const out = sample(c.now);
      return out.ok
        ? { kind: "verified", pid, cfg, result: out.result }
        : { kind: "unverified", pid, text: out.error };
    };
    if (agy ? !agy.installed : kind === "codex" || !Object.hasOwn(supplied ?? {}, kind))
      return () => ({ kind: "local", sample: run() });
    const key = identity(kind, cfg, c);
    if (accounts.has(key)) deferNow("overlapping probe accounts");
    accounts.add(key);
    const attempt = () => {
      // Marked before the request: from here the write guard bars Python and a second sampler.
      markWrite();
      return run();
    };
    return () => ({ kind: "live", pid, identity: { kind: "known", key }, run: attempt });
  });
  return plans.map((plan) => plan());
}
