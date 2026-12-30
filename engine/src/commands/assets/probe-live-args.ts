// Argv parsing, probe inference, seeding, sampling, and output formatting for AC-16d3a (#618).
import { join } from "node:path";

import { strip, type YamlMap, type YamlValue } from "../../core/yaml.ts";
import { parseTime, type Now } from "../../reviewer-selection/quota.ts";
import { expandUser as sharedExpandUser } from "../shared/paths.ts";
import { deferNow, finish, handled } from "../shared/result.ts";
import { probeHelpCommand } from "./probe-caller.ts";
import { clearProvider, has, isMap, strOf } from "./probe-merge.ts";
import * as sh from "./probe-sample-helpers.ts";
import { mergeAccountSample, mergeGroupSample } from "./probe-sample-merge.ts";
import { formatStatusNow, type StatusCommandOptions } from "./status.ts";

type Rec = Readonly<Record<string, unknown>>;
export type Env = Readonly<Record<string, string | undefined>>;
export type ParsedLiveProbe = {
  readonly assets: string | undefined;
  readonly catalog: string | undefined;
  readonly now: string | undefined;
  readonly available: string[] | undefined;
  readonly provider: string | undefined;
  readonly ledger: string | undefined;
  readonly init: boolean;
  readonly fresh: boolean;
  readonly full: boolean;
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
export type { StatusCommandOptions };
export * from "./probe-caller.ts";
export type { ProbeEmit, ProbeRecord, QuotaSampleRow } from "./probe-sample-helpers.ts";
export { clearProvider, has, isMap, mergeAccountSample, mergeGroupSample };
export { strOf };

const BOOLS = new Set(["--init", "--fresh", "--full"]);
const STRS = new Set(["--assets", "--catalog", "--now", "--provider", "--ledger", "--available"]);
const BUILTIN = new Set(["antigravity", "claude", "codex"]);
const isCatalogFlagToken = (v: string): boolean => {
  if (v.startsWith("--")) return true;
  if (!v.startsWith("-") || v.length < 2) return false;
  const c = v.charCodeAt(1);
  return (c >= 65 && c <= 90) || (c >= 97 && c <= 122);
};
function validateCatalogArg(v: string | undefined, eq: number): string {
  if (v === undefined || (eq < 0 && isCatalogFlagToken(v))) {
    finish(
      handled(
        2,
        [],
        "usage: orch.py probe [options]\norch.py probe: error: argument --catalog: expected one argument\n",
      ),
    );
  }
  if (eq < 0 && v.startsWith("-")) deferNow("flag");
  if (strip(v) === "") {
    finish(
      handled(1, [
        "error: --catalog requires a non-empty path",
        `error: 1 problem(s); action: supply a non-empty path to --catalog; see ${probeHelpCommand()}`,
      ]),
    );
  }
  return v;
}
function invalidArgs(): never {
  return finish(
    handled(
      2,
      [],
      "error: invalid probe arguments\naction: correct the probe arguments and retry\n",
    ),
  );
}

function parseOffers(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined;
  const pairs = raw.split(",").map(strip).filter(Boolean);
  if (raw.startsWith("@") || pairs.some((pair) => pair.indexOf(":") < 1 || pair.endsWith(":")))
    deferNow("probe --available needs discovery");
  return pairs;
}

export function parseLiveProbeArgv(argv: readonly string[]): ParsedLiveProbe {
  const [s, b] = [new Map<string, string>(), new Set<string>()];
  for (let i = 0; i < argv.length; i++) {
    const tok = argv[i] ?? "";
    if (tok === "--" || !tok.startsWith("-")) invalidArgs();
    if (BOOLS.has(tok)) {
      b.add(tok);
      continue;
    }
    const eq = tok.indexOf("=");
    const f = eq < 0 ? tok : tok.slice(0, eq);
    if (!STRS.has(f)) deferNow("flag");
    const v = eq < 0 ? argv[++i] : tok.slice(eq + 1);
    if (f === "--catalog") {
      s.set(f, validateCatalogArg(v, eq));
      continue;
    }
    if (v === undefined) invalidArgs();
    // argparse's classification of dash-prefixed values varies across Python versions.
    if (eq < 0 && v.startsWith("-")) deferNow("flag");
    if ((f === "--assets" || f === "--ledger") && strip(v) === "") invalidArgs();
    s.set(f, v);
  }
  return {
    available: parseOffers(s.get("--available")),
    assets: s.get("--assets"),
    catalog: s.get("--catalog"),
    now: s.get("--now"),
    provider: s.get("--provider"),
    ledger: s.get("--ledger"),
    init: b.has("--init"),
    fresh: b.has("--fresh"),
    full: b.has("--full"),
  };
}

export function parseLiveProbeNow(raw: string | undefined, env: Env): { iso: string; now: Now } {
  const iso = formatStatusNow(raw, env);
  const s = iso.slice(-6, -5) === "-" ? -1 : 1;
  const off = s * (Number(iso.slice(-5, -3)) * 60 + Number(iso.slice(-2)));
  const ms = parseTime(iso, { ms: 0, offsetMinutes: off });
  if (ms === undefined) return deferNow("--now invalid");
  const now: Now = { ms: Number(ms), offsetMinutes: off };
  return { iso, now };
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
  now: Now,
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
