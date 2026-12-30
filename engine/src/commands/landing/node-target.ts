// The tip policy and target reads of land-check, shared with `review-round`. It imports review leaves
// only: `review/entry.ts` exports the round ports, which read their target here.

import {
  assetsPath,
  GIT_TIMEOUT_CODE,
  runGit,
  spawnUtf8Exec,
  type YamlMap,
} from "../../core/entry.ts";
import { readRegularFile } from "../../regular-file.ts";
import { defer, Defer, installedVersion } from "../review/node-round-helpers.ts";
import * as rev from "../review/round-adapters.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import {
  modelsField,
  repoOf,
  retroField,
  SURFACE,
  tipFamilies,
  type TipCatalog,
} from "./tip-policy-fields.ts";

export { repoOf, tipFamilies, type TipCatalog };

type Env = p9a.NodeLandingEnv;
type Emit = (l: string) => void;
const PL = "Land Implement Review PR Evidence Verification Checkpoints Conversations";
const PLAIN = new Set(PL.split(" "));
const PROD_REMOTE = rev.pythonRegex(String.raw`^[A-Za-z0-9_][A-Za-z0-9_.-]*\Z`);
const validProdRemote = (raw: string): boolean =>
  PROD_REMOTE.test(raw) && !raw.includes("..") && !raw.endsWith(".");
const CH: Record<string, string> = { "Merge-queue": "on off" };
CH["Merge-queue-checks"] = "auto before-enqueue in-queue";
CH["Review-attest"] = "reviewer orchestrator-with-run-id";
const GP = "--no-replace-objects -c core.fsmonitor=false -c core.hooksPath=/dev/null".split(" ");
const GE = { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" };
CH["Publish-mode"] = "draft+hold ready+hold queue-on-publish";
const E0 = { errors: [] as string[], invalidFields: [] as string[], sourceRel: null };
const ET: ld.TipPolicy = { ...E0, fields: {}, parsed: {}, warnings: [], skillHold: null };
const plain = (v: f.PyJson): ld.Json => {
  if (v instanceof f.PyFloat)
    return Number.isInteger(v.value) || !Number.isFinite(v.value) ? defer("float") : v.value;
  if (v instanceof f.PyInt) return defer("bigint");
  if (f.isList(v)) return v.map(plain);
  if (!f.isDict(v)) return v;
  const entries: [string, ld.Json][] = [];
  v.forEach((x, k) => entries.push([k, plain(x)]));
  return Object.fromEntries(entries);
};

export const nodeReadJson =
  (env: p9a.Env, cwd = process.cwd()): ld.ReadJson =>
  (raw) => {
    const abs = f.pyJoin(cwd, f.expandUser(raw, env));
    try {
      return plain(f.pyJsonLoads(f.decode(readRegularFile(abs)), true));
    } catch (e) {
      if (e instanceof f.DupKeyError) defer("dup key");
      if (e instanceof f.PyValueError || e instanceof Defer) throw e;
      throw new f.PyOSError(e instanceof Error ? e.message : String(e));
    }
  };

export function nodeCheckoutGit(o: Env, cwd: string): rev.Git {
  const [env, exec] = [{ ...o.env, ...GE, GIT_OPTIONAL_LOCKS: "0" }, o.exec ?? spawnUtf8Exec];
  return (args, input) => {
    const dl = o.gitDeadline?.() ?? null;
    const ms =
      dl === null ? Infinity : Math.max(0, (dl - p9a.nodeClock({ ...o }).monotonic()) * 1000);
    const go = { cwd, env, keepEnv: Object.keys(env), timeoutMs: ms, ...(input ? { input } : {}) };
    return runGit(exec, [...GP, ...args], go);
  };
}

function validOption(key: string, name: string, v: f.PyJson): boolean {
  if (key === "Review-options") return rev.REVIEW_OPTION_CHECKS[name]?.(v) === true;
  if (key === "Surface") return SURFACE[name]?.(v) === true;
  const integer = typeof v === "number" && Number.isInteger(v) && v <= 2 ** 31 - 1;
  if (key === "Worktrees") {
    if (name === "retire") return v === "advise" || v === "auto" || v === "off";
    return integer && v >= 0;
  }
  if (name === "usage_enabled") return typeof v === "boolean";
  if (name === "daily_min_ratio") {
    const ratio = v instanceof f.PyFloat ? v.value : v;
    return typeof ratio === "number" && ratio >= 0 && ratio <= 1;
  }
  if (["usage_max_rows", "usage_source_bytes", "daily_min_baseline_rows"].includes(name))
    return integer && v > 0;
  return false;
}

// highRiskRules splits at every semicolon. Each fragment must stand on its own.
function standalone(value: string): boolean {
  let [paren, bracket, tick] = [0, 0, false];
  for (const c of value) {
    if (c === "`") tick = !tick;
    if (tick) continue;
    if (c === "(") paren++;
    if (c === ")") paren--;
    if (c === "[") bracket++;
    if (c === "]") bracket--;
    if (paren < 0 || bracket < 0) return false;
  }
  return !tick && paren === 0 && bracket === 0;
}

function riskRules(raw: string): ld.Json {
  const [k, rules] = ["High risk", rev.highRiskRules(raw)];
  for (const { kind, value } of rules) {
    if (!value || !standalone(value)) return defer(k);
    if (kind === "class") continue;
    if (kind === "glob" && value.includes("`")) return defer(k);
    if (p9a.INVALID_RISK_PATH.test(value) || (kind === "source" && rev.hasGlobMagic(value)))
      return defer(k);
    try {
      if (kind === "glob") rev.globRegExp(value);
    } catch {
      return defer(k);
    }
  }
  return rules;
}

function skillRequirement(raw: string): string {
  const [parts, actual] = [raw.slice(2).split("."), installedVersion().split(".")];
  const valid = parts.every(
    (x) => Number.isSafeInteger(Number(x)) && Number(x) >= 0 && String(Number(x)) === x,
  );
  if (!raw.startsWith(">=") || parts.length !== 3 || !valid) return defer("Skill-version");
  const diff = parts.findIndex((x, i) => x !== actual[i]);
  return diff < 0 || Number(parts[diff]) < Number(actual[diff]) ? raw : defer("Skill-version");
}

function extendedField(k: string, raw: string, hasLanes: boolean): ld.Json {
  if (["Retro lanes", "Retro land", "Retro", "Priority"].includes(k)) {
    return retroField(k, raw, hasLanes);
  }
  if (k === "Repo-name") return ld.validRepoName(raw) ? raw : defer(k);
  if (k === "High risk") return riskRules(raw);
  if (k === "Owner-language") return p9a.OWNER_LANGUAGE.test(raw) ? raw : defer(k);
  if (k === "Skill-version") return skillRequirement(raw);
  if (k === "Merged-result check") {
    let value: ld.Json;
    try {
      value = plain(f.pyJsonLoads(raw, true));
    } catch {
      return defer(k);
    }
    if (
      Array.isArray(value) &&
      value.length > 0 &&
      value.every((s) => typeof s === "string" && s !== "" && !s.includes("\0"))
    )
      return value as string[];
  }
  if (["Review-options", "Worktrees", "Ledger", "Surface"].includes(k)) {
    const pair = rev.typed(k, raw);
    if (!pair || pair[1]) return defer(k);
    if ([...pair[0]].some(([name, v]) => !validOption(k, name, v))) return defer(k);
    return plain(pair[0]);
  }
  return defer(`tip ${k}`);
}
type Families = () => ReadonlySet<string>;
export const defaultTipCatalog = (o: Env): TipCatalog => ({
  assetsPath: assetsPath(o.env, o.env["HOME"] ?? ""),
});

export function tipFields(
  p: ReturnType<typeof rev.policyAtCommit>,
  families: Families,
): ld.TipPolicy {
  if (!p.found) return ET;
  if (p.invalidFields.has("Skill-version")) defer("Skill-version");
  const parsed: Record<string, ld.Json> = {};
  for (const k of p.fields.keys()) {
    const raw = p.fields.get(k) ?? "";
    const sig = k === "Review-signal" && ld.reviewSignal(raw) !== undefined;
    const prod = k === "Prod-remote" && validProdRemote(raw);
    if (PLAIN.has(k) || sig || prod || (CH[k]?.split(" ") ?? []).includes(raw)) parsed[k] = raw;
    else if (k === "Models") {
      if (p.warnings.length > 0 || p.errors.length > 0) return defer("tip Models");
      parsed[k] = modelsField(raw, families());
    } else parsed[k] = extendedField(k, raw, p.fields.has("Retro lanes"));
  }
  const [errors, invalidFields] = [[...p.errors], [...p.invalidFields]];
  const r = { errors, invalidFields, sourceRel: p.source ?? null };
  return { ...ET, ...r, fields: Object.fromEntries(p.fields), parsed };
}

export function readTip(
  d: string,
  t: string,
  g: rev.Git,
  to: boolean,
  families: Families,
): ld.TipPolicy | null {
  try {
    return tipFields(rev.policyAtCommit(d, t, g), families);
  } catch (e) {
    if (!(e instanceof f.PyValueError)) throw e;
    if (to && g(["cat-file", "-t", t]).code === GIT_TIMEOUT_CODE) throw new ld.LandingTimeout("t");
    return null;
  }
}

export function nodeTargetReader(
  o: Env,
  root: string,
  as: YamlMap,
  emit: Emit,
  families: Families = () => tipFamilies(defaultTipCatalog(o)),
): ld.TargetReader {
  const git = ld.faithfulGit(nodeCheckoutGit(o, root), root);
  const rem = f.remotePorts({ exec: o.exec ?? spawnUtf8Exec, git, root, env: o.env });
  const tipPolicy = (t: string) => readTip(root, t, git, true, families);
  const { lsRemote, forgeRemotes } = rem;
  const ports = { lsRemote, tipPolicy, readState: nodeReadJson(o.env, o.cwd), forgeRemotes };
  return ld.targetReader({ git, root, assets: as, emit, ports });
}
