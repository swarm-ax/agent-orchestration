import type { YamlMap } from "../../core/yaml.ts";
import { markWrite } from "../../slice-router/wrote.ts";
import { deferNow } from "../shared/result.ts";
import type { ProbeSample, ProbeTarget } from "./probe-barrier.ts";
import * as h from "./probe-live-args.ts";
import * as paths from "./probe-paths.ts";
import type { ProbeNow } from "./probe-sample-helpers.ts";
import { prepareAntigravity } from "./probe-sampler-antigravity.ts";
import type { AssetsFileOps } from "./transaction.ts";

type Context = h.ProbeSamplerContext & {
  caller: paths.ProbeCaller;
  now: ProbeNow;
  ops: AssetsFileOps;
  catalog: YamlMap;
  p: h.ParsedLiveProbe;
};

function identity(kind: string, cfg: h.ProbeRecord, c: Context, account?: paths.ProbePath): string {
  const dir = kind === "claude" ? cfg.config_dir : cfg.home;
  if (dir !== undefined && typeof dir !== "string") deferNow("unknown probe account");
  if (cfg.group !== undefined && typeof cfg.group !== "string") deferNow("unknown probe identity");
  const path =
    account ??
    c.caller.userPath(
      h.has(dir)
        ? dir
        : h.has(c.caller.home)
          ? c.caller.home
          : deferNow("probe home needs caller account resolution"),
    );
  if (path.shown.includes("\0") || path.shown.split("/").includes(".."))
    deferNow("unknown probe identity");
  const real = paths.admitPath(path.raw, c.ops, { requireOpenable: false });
  const stat = c.ops.lstat(real);
  return JSON.stringify([kind, real, stat?.dev.toString(), stat?.ino.toString()]);
}

function sampleAccount(kind: string, cfg: h.ProbeRecord, caller: paths.ProbeCaller) {
  if (kind !== "codex" && kind !== "claude") return undefined;
  const configured = kind === "codex" ? cfg.codex_home : cfg.config_dir;
  return caller.userPath(paths.probeAccountSetting(kind, configured, caller.env));
}

export function prepareTargets(
  targets: readonly YamlMap[],
  c: Context,
  /** Injected samplers; `undefined` on the public route, the only one that may run agy. */
  supplied: h.ProbeSamplers | undefined,
  local: h.ProbeSamplers,
): ProbeTarget[] {
  const accounts = new Set<string>();
  const { cwd, env, userPath } = c.caller;
  const { cacheDir, cacheTtl, fresh } = c;
  const plans = targets.map((row): (() => ProbeTarget) => {
    const pid = h.strOf(row, "id");
    if (!h.has(pid)) deferNow("missing probe id");
    const cfg = h.inferProbe(row);
    if (!cfg) return () => ({ kind: "local", sample: { kind: "manual", pid } });
    const kind = cfg["kind"];
    if (typeof kind !== "string") deferNow("invalid probe kind");
    const fn = Object.hasOwn(local, kind) ? local[kind] : undefined;
    const accountPath = sampleAccount(kind, cfg, c.caller);
    const agy =
      kind === "antigravity" && supplied === undefined && !c.p.capabilities
        ? prepareAntigravity(cfg, { cwd, env, userPath, catalog: h.yamlToPlain(c.catalog) })
        : undefined;
    const sample =
      agy?.sample ??
      (fn && ((now) => fn(cfg, now, { cwd, cacheDir, cacheTtl, fresh, accountPath })));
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
    const key = identity(kind, cfg, c, accountPath);
    if (accounts.has(key)) deferNow("overlapping probe accounts");
    accounts.add(key);
    const attempt = () => {
      if (identity(kind, cfg, c, accountPath) !== key) deferNow("probe account changed");
      // Marked before the request: from here the write guard bars Python and a second sampler.
      markWrite();
      return run();
    };
    return () => ({ kind: "live", pid, identity: { kind: "known", key }, run: attempt });
  });
  return plans.map((plan) => plan());
}
