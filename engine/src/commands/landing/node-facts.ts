// B7a P9b: Node ReadJson, missingTarget, TargetReader, PreflightFacts, PolicyFacts (#617).
import { readFileSync } from "node:fs";

import { shellQuote } from "../../commands-dispatch/pycompat.ts";
import {
  assetsPath,
  GIT_TIMEOUT_CODE,
  loadAssets,
  runGit,
  spawnUtf8Exec,
  type YamlMap,
} from "../../core/entry.ts";
import * as rev from "../review/entry.ts";
import { Defer, defer, nowIso, installedVersion } from "../review/node-round-helpers.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { defaultClosing } from "./node-reviews.ts";
import {
  modelsField,
  repoOf,
  retroField,
  tipFamilies,
  type TipCatalog,
} from "./tip-policy-fields.ts";
type Env = p9a.NodeLandingEnv;
// Python queue and merge receipts have no lineage side effect in daemon-free runs.
export function receiptClosing(
  o: Env,
  ledger: string,
  repo: string,
  explicit = false,
): f.ClosingPorts {
  const closing = defaultClosing(o, ledger, repo, explicit);
  if (o.env["AO_NO_DAEMON"] !== "1") return closing;
  return { disabled: true, reviewRows: closing.reviewRows, recorder: closing.recorder };
}

type Emit = (l: string) => void;
const PL = "Land Implement Review PR Evidence Verification Checkpoints Conversations";
const PLAIN = new Set(PL.split(" "));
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
      return plain(f.pyJsonLoads(f.decode(readFileSync(abs)), true));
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

export function missingTarget(o: Env, root: string, a: ld.LandArgs): string {
  const [num, git, repos] = [rev.capRefKey(a["ref"]), nodeCheckoutGit(o, root), new Set<string>()];
  const tail = typeof num === "string" && num.startsWith("PR-") ? num.slice(3) : "";
  if (tail.length > 0 && Array.from(tail).every((c) => c >= "0" && c <= "9"))
    for (const r of git(["remote"]).text.replaceAll("\r\n", "\n").split("\n").filter(Boolean)) {
      const u = git(["remote", "get-url", "--", r]);
      const rp = u.code === 0 ? f.landingRemoteRepo(u.text.trim()) : null;
      if (rp !== null) repos.add(rp);
    }
  const fb = ["git", "-C", root, "remote", "-v"].map(shellQuote).join(" ");
  return repos.size === 1 ? ld.landCheckCommand(a, ["--target", `${[...repos][0]}#${tail}`]) : fb;
}

function validOption(key: string, name: string, v: f.PyJson): boolean {
  if (key === "Review-options") return rev.REVIEW_OPTION_CHECKS[name]?.(v) === true;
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
  if (["Review-options", "Worktrees", "Ledger"].includes(k)) {
    const pair = rev.typed(k, raw);
    if (!pair || pair[1]) return defer(k);
    if ([...pair[0]].some(([name, v]) => !validOption(k, name, v))) return defer(k);
    return plain(pair[0]);
  }
  return defer(`tip ${k}`);
}
type Families = () => ReadonlySet<string>;
const defaultTipCatalog = (o: Env): TipCatalog => ({
  assetsPath: assetsPath(o.env, o.env["HOME"] ?? ""),
});

function tipFields(p: ReturnType<typeof rev.policyAtCommit>, families: Families): ld.TipPolicy {
  if (!p.found) return ET;
  if (p.invalidFields.has("Skill-version")) defer("Skill-version");
  const parsed: Record<string, ld.Json> = {};
  for (const k of p.fields.keys()) {
    const raw = p.fields.get(k) ?? "";
    const sig = k === "Review-signal" && ld.reviewSignal(raw) !== undefined;
    if (PLAIN.has(k) || sig || (CH[k]?.split(" ") ?? []).includes(raw)) parsed[k] = raw;
    else if (k === "Models") {
      if (p.warnings.length > 0 || p.errors.length > 0) return defer("tip Models");
      parsed[k] = modelsField(raw, families());
    } else parsed[k] = extendedField(k, raw, p.fields.has("Retro lanes"));
  }
  const [errors, invalidFields] = [[...p.errors], [...p.invalidFields]];
  const r = { errors, invalidFields, sourceRel: p.source ?? null };
  return { ...ET, ...r, fields: Object.fromEntries(p.fields), parsed };
}

function readTip(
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

export type NodePreflightFactsOptions = Record<"repoDir" | "ledgerPath", string> & {
  assets: YamlMap;
  emit: Emit;
  full?: boolean;
  catalog?: TipCatalog;
  decidedAssets?: f.DecidedAssets;
  closing?: f.ClosingPorts;
  onPrepared?: (pf: f.LandingPreflight) => void;
};

export function nodePreflightFacts(o: Env, opts: NodePreflightFactsOptions): ld.PreflightFacts {
  const { repoDir: d, assets: as, emit: out, ledgerPath: lp } = opts;
  const [files, clock, git] = [
    f.nodeStateFiles(o.cwd),
    p9a.nodeClock({ ...o }),
    nodeCheckoutGit(o, d),
  ];
  const [dec, env] = [opts.decidedAssets ?? { decided: "", read: () => "" }, o.env];
  const ci: f.CiPorts = {
    files,
    locks: f.nodeLocks({ ...clock }),
    env,
    full: opts.full === true,
    out,
  };
  const prepGit: f.PreparePorts = { ...p9a.nodeLocalGit(o), observePreflight: () => undefined };
  const range = (a: ld.LandArgs): f.RangeReadPorts => {
    const [adm, dl] = [p9a.nodeAdmissionPorts(o, a, dec), a["_wait_checks_deadline"]];
    const ad = { raw: a, ledgerRealpath: files.realpath(lp) };
    const opt = { deadline: typeof dl === "number" ? dl : undefined };
    return {
      read: (x) => {
        const raw = p9a.nodeForgeCall(o, x, "read", null, opt) as f.PyObject;
        if (ld.optStr(a, "plan_ref") !== undefined) ld.requirePlanProof(a, raw, git);
        return raw;
      },
      hasForgeRepo: p9a.hasForgeRepo(o),
      oneCallState: (x) => {
        const [h, b, is] = f.githubOneCallState(adm, x, ad, opt);
        return [h, b, Array.isArray(is) ? is.map((s: string): f.PyJson => s) : []];
      },
      adapterAdmission: (x, c) => f.adapterAdmission(adm, x, ad, c, opt),
      closingIssues: p9a.f1ClosingIssues(o),
    };
  };
  const families = () => tipFamilies(opts.catalog ?? defaultTipCatalog(o));
  const sel = () => tipFields(rev.selectedPolicy(d, true, { ...env })[1], families);
  const st = (a: ld.LandArgs) =>
    p9a.nodeStatusPorts(o, a, opts.closing ?? receiptClosing(o, lp, d));
  return {
    target: nodeTargetReader(o, d, as, out, families),
    reconcileMergedReceipt: (a) => f.reconcileMergedGithubReceipt(st(a), a, d),
    prepare: (a, once, saved) => {
      const r = f.preparedLanding({ range: range(a), git: prepGit, repoDir: d }, a, once, saved);
      opts.onPrepared?.(r.preflight);
      return { a: r.a, prepared: r.prepared };
    },
    reportForgeCi: (s) => f.reportRangeCi(ci, lp, s),
    missingTarget: (a) => missingTarget(o, d, a),
    realpath: (p) => files.realpath(f.expandUser(p, env)),
    checkoutCompatibility: () => ({ warnings: [], hold: rev.compatibility(d, { ...env }) ?? null }),
    reviewOptions: (p) => rev.reviewOptions({ map: as, text: "" }, p) as ld.JsonObject,
    identityPolicy: (t) => (t === null ? sel() : readTip(d, t, git, false, families))?.parsed ?? {},
  };
}

export type NodePolicyFactsOptions = Record<"repoDir" | "ledgerPath", string> &
  Record<"assets" | "rawAssets", YamlMap> & { a: ld.LandArgs; targetPolicy: ld.JsonObject };

export const logRepo = (o: Env, cwd: string, aliases: ld.Aliases): string =>
  repoOf("", { cwd, env: o.env }, (n) => ld.aliasRepo(n, aliases) ?? n);

export function nodePolicyFacts(o: Env, opts: NodePolicyFactsOptions): ld.PolicyFacts {
  const { a, repoDir: d, assets: as, targetPolicy: tp, ledgerPath: lp } = opts;
  const git = nodeCheckoutGit(o, d);
  return {
    router: p9a.minimalIdentityRouter(as, null),
    now: () => new Date(nowIso(a["now"])),
    projectRepoName: () => rev.projectRepoName(d) ?? null,
    isWorkTree: () => git(["rev-parse", "--is-inside-work-tree"]).text.trim() === "true",
    logRepo: (al) => logRepo(o, d, al),
    checkoutIdentity: (baseTip, aliases) => {
      const ci = rev.checkoutIdentity(d, { baseTip, aliases, includeInferred: true }, git);
      return { names: [...ci.names], inferred: [...ci.inferred] };
    },
    ledgerRepos: (ref, strict) => {
      const names = new Set<string>();
      try {
        rev.refRows(lp, ref, names, d, { strict, git });
        return [...names];
      } catch (e) {
        if (e instanceof rev.LedgerAccessError || e instanceof f.PyOSError) return null;
        throw e;
      }
    },
    reviewOptions: (k) =>
      rev.reviewOptions({ map: k ? new Map() : as, text: "" }, k ? {} : tp) as ld.JsonObject,
    legacyItemRefs: ld.legacyItemRefs,
    highRisk: () => ld.landingHighRisk(a, git, tp),
  };
}

export { p9a };

export { admissionReader, replayObjects } from "./admission-io.ts";

/** The assets file as the caller's harness reads its provider aliases; the text stays as read. */
export const seen = <T extends { readonly map: YamlMap }>(
  file: T,
  env: Parameters<typeof ld.harnessAliases>[1],
): T => ({ ...file, map: ld.harnessAliases(file.map, env) });

// Legacy association holds inspect harness overlays first.
export function checkGlobalPools(assets: YamlMap): void {
  const providers = assets.get("providers");
  if (providers === undefined || providers === null) return;
  if (!Array.isArray(providers)) defer("providers is not a list");
  ld.checkedView(new Map([["providers", providers]]));
}

export function landingPaths(
  o: Env,
  files: ReturnType<typeof f.nodeStateFiles>,
): {
  exp: (path: string) => string;
  apOf: (a: ld.LandArgs) => string;
  ledgerOf: (a: ld.LandArgs) => string;
  lockPath: (ledger: string) => string;
} {
  const exp = (p: string) => f.pyJoin(o.cwd, f.expandUser(p, o.env));
  const apOf = (a: ld.LandArgs) =>
    exp(ld.optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? ""));
  const ledgerOf = (a: ld.LandArgs) =>
    exp(ld.optStr(a, "ledger") ?? f.pyJoin(f.pySplit(files.abspath(apOf(a)))[0], "ledger.jsonl"));
  const lockPath = (p: string) => f.reviewsLockPath(files.realpath(p));
  return { exp, apOf, ledgerOf, lockPath };
}

type OffersError = { status: "handled"; exitCode: number; stdout: string; stderr: string };
export function offersAssetsError(a: ld.LandArgs, o: Env): OffersError | undefined {
  if (ld.optStr(a, "available") === undefined) return undefined;
  const path = ld.optStr(a, "assets") ?? assetsPath(o.env, o.env["HOME"] ?? "");
  const file = f.pyJoin(o.cwd, path);
  const failure = (stdout: string): OffersError => ({
    status: "handled",
    exitCode: 1,
    stdout,
    stderr: "",
  });
  const loaded = loadAssets(path, () => {
    try {
      return readFileSync(file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      return undefined;
    }
  });
  if (loaded.ok) return undefined;
  if (loaded.reason === "unreadable") return failure(`action: ${loaded.message}\n`);
  return failure(`error: ${loaded.message}\nerror: 1 problem(s); action: fix ${path} and rerun\n`);
}
