// Argv parsing, probe inference, seeding, sampling, and output formatting for AC-16d3a (#618).
import { join } from "node:path";

import type { YamlMap, YamlValue } from "../../core/yaml.ts";
import { expandUser as sharedExpandUser } from "../shared/paths.ts";
import { deferNow } from "../shared/result.ts";
import { probeClock } from "./probe-clock.ts";
import { clearProvider, has, isMap, strOf } from "./probe-merge.ts";
import * as sh from "./probe-sample-helpers.ts";
import { mergeAccountSample, mergeGroupSample } from "./probe-sample-merge.ts";
import type { StatusCommandOptions } from "./status.ts";

type Rec = Readonly<Record<string, unknown>>;
export type Env = Readonly<Record<string, string | undefined>>;
export type ProbeDiscovery =
  | { kind: "omitted"; pairs?: undefined }
  | { kind: "inline" | "text" | "capabilities"; pairs: string[] };

export type ParsedLiveProbe = {
  readonly assets: string | undefined;
  readonly catalog: string | undefined;
  readonly now: string | undefined;
  readonly discovery: ProbeDiscovery;
  readonly capabilities: boolean;
  readonly provider: string | undefined;
  readonly ledger: string | undefined;
  readonly init: boolean;
  readonly fresh: boolean;
  readonly full: boolean;
  readonly lowThreshold: number | undefined;
  readonly exhaustedThreshold: number | undefined;
};
export type EnvProbes = {
  dirExists: (p: string) => boolean;
  fileExists: (p: string) => boolean;
  hasAgy: () => boolean;
};
export type ProbeSamplerContext = {
  readonly cwd?: string;
  readonly cacheDir: string;
  readonly fresh: boolean;
  readonly cacheTtl: number;
};
export type ProbeSampleOutcome =
  | { readonly ok: true; readonly result: sh.ProbeRecord }
  | { readonly ok: false; readonly error: string };
type ProbeSamplerFn = (c: Rec, n: sh.ProbeNow, x: ProbeSamplerContext) => ProbeSampleOutcome;
export type ProbeSamplers = Readonly<Partial<Record<string, ProbeSamplerFn>>>;
export type SampleAct =
  | { ok: false; text: string }
  | { ok: true; pid: string; cfg: Rec; res: sh.ProbeRecord };
export type { ParsedAvailableFile as BridgeAvailability } from "../../host/discovery.ts";
export type { StatusCommandOptions };
export { parseLiveProbeArgv } from "./probe-argv.ts";
export * from "./probe-caller.ts";
export type { ProbeEmit, ProbeRecord, QuotaSampleRow } from "./probe-sample-helpers.ts";
export { clearProvider, has, isMap, mergeAccountSample, mergeGroupSample };
export { strOf };

const BUILTIN = new Set(["antigravity", "claude", "codex"]);

export function parseLiveProbeNow(
  raw: string | undefined,
  env: Env,
): ReturnType<typeof probeClock> {
  return probeClock(raw, env, new Date());
}

export function expandUser(raw: string, home: string): string {
  return sharedExpandUser(raw, home) ?? deferNow("tilde");
}

export function yamlToPlain(v: YamlValue | undefined): unknown {
  if (v === undefined || v === null || typeof v !== "object") return v;
  if (Array.isArray(v)) return v.map(yamlToPlain);
  const out: Record<string, unknown> = {};
  for (const [k, val] of Array.from(v)) out[k] = yamlToPlain(val);
  return out;
}

const pyTruthy = (v: YamlValue | undefined): boolean =>
  Array.isArray(v) ? v.length > 0 : v instanceof Map ? v.size > 0 : Boolean(v);

export function inferProbe(pool: YamlMap): Record<string, unknown> | undefined {
  if (strOf(pool, "policy") === "avoid") return undefined;
  const pr = pool.get("probe");
  if (isMap(pr) && pyTruthy(pr.get("kind"))) {
    if (typeof pr.get("kind") !== "string") deferNow("non-string probe.kind");
    return yamlToPlain(pr) as Record<string, unknown>;
  }
  const badPol = pool.has("policy") && typeof pool.get("policy") !== "string";
  if (Boolean(pool.get("pay_per_use")) || badPol) return undefined;
  const id = (strOf(pool, "id") ?? "").toLowerCase();
  return BUILTIN.has(id) ? { kind: id } : undefined;
}

export function seedDefaultProviders(env: Env, home: string, probes: EnvProbes): YamlMap[] {
  const cx = has(env.CODEX_HOME) ? env.CODEX_HOME : "~/.codex";
  const cl = has(env.CLAUDE_CONFIG_DIR) ? env.CLAUDE_CONFIG_DIR : "~/.claude";
  const out: YamlMap[] = [];
  const add = (id: string, p: [string, YamlValue][]) => {
    const m: YamlMap = new Map();
    m.set("id", id);
    m.set("probe", new Map(p));
    out.push(m);
  };
  if (probes.dirExists(expandUser(cx, home))) add("codex", [["kind", "codex"]]);
  if (probes.fileExists(join(expandUser(cl, home), ".credentials.json")))
    add("claude", [
      ["kind", "claude"],
      ["config_dir", cl],
    ]);
  if (probes.hasAgy()) add("antigravity", [["kind", "antigravity"]]);
  return out;
}

export function formatProbeOutput(
  emits: readonly sh.ProbeEmit[],
  full: boolean,
  cap = 10,
): string[] {
  const [notices, rows]: [string[], string[]] = [[], []];
  for (const e of emits) {
    if (e.policyChange === true) notices.push(e.text);
    else if (full || e.compact) rows.push(full || e.short === undefined ? e.text : e.short);
  }
  const rest =
    full || rows.length <= cap
      ? rows
      : [...rows.slice(0, cap), `… ${rows.length - cap} more (rerun with --full)`];
  return [...notices, ...rest];
}

export function sampleTargets(
  targets: readonly YamlMap[],
  opts: ProbeSamplerContext,
  now: sh.ProbeNow,
  samplers?: ProbeSamplers,
): { acts: SampleAct[]; samples: sh.QuotaSampleRow[] } {
  const [acts, samples]: [SampleAct[], sh.QuotaSampleRow[]] = [[], []];
  for (const x of targets) {
    const [pid, cfg] = [strOf(x, "id"), inferProbe(x)];
    if (!has(pid) || cfg === undefined) continue;
    const kind = typeof cfg["kind"] === "string" ? cfg["kind"] : "";
    const fn = samplers !== undefined && Object.hasOwn(samplers, kind) ? samplers[kind] : undefined;
    if (fn === undefined) {
      if (BUILTIN.has(kind)) deferNow(`sampler '${kind}'`);
      acts.push({ ok: false, text: `${pid}: unverified (unknown probe kind ${kind})` });
    } else {
      const out = fn(cfg, now, opts);
      if (!out.ok) acts.push({ ok: false, text: `${pid}: ${out.error}` });
      else {
        samples.push(...sh.quotaSamples(pid, out.result));
        acts.push({ ok: true, pid, cfg, res: out.result });
      }
    }
  }
  return { acts, samples };
}
