// The tip policy and target reads of land-check, shared with `review-round`. It imports review leaves
// only: `review/entry.ts` exports the round ports, which read their target here.

import {
  GIT_TIMEOUT_CODE,
  type Policy,
  runGit,
  spawnUtf8Exec,
  type YamlMap,
} from "../../core/entry.ts";
import { readRegularFile } from "../../regular-file.ts";
import { defer, Defer, wrapDefer } from "../review/node-round-helpers.ts";
import {
  checkoutDiagnostics,
  declaredMinimum,
  policyDiagnostics,
} from "../review/policy-diagnostics.ts";
import { isCommitSha } from "../review/refs.ts";
import * as rev from "../review/round-adapters.ts";
import * as p9a from "./entry-p9a.ts";
import * as ld from "./entry.ts";
import * as f from "./forge/entry.ts";
import { repoOf, serializable, tipField } from "./tip-policy-fields.ts";

export { checkoutDiagnostics, repoOf, serializable };

type Env = p9a.NodeLandingEnv;
type Emit = (l: string) => void;
const GP = "--no-replace-objects -c core.fsmonitor=false -c core.hooksPath=/dev/null".split(" ");
const GE = { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_NO_LAZY_FETCH: "1" };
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

export function nodeCheckoutGit(o: Env, cwd: string, limit?: number): rev.Git {
  const [env, exec] = [{ ...o.env, ...GE, GIT_OPTIONAL_LOCKS: "0" }, o.exec ?? spawnUtf8Exec];
  return (args, input) => {
    const dl = limit ?? o.gitDeadline?.() ?? null;
    const ms =
      dl === null ? Infinity : Math.max(0, (dl - p9a.nodeClock({ ...o }).monotonic()) * 1000);
    const go = { cwd, env, keepEnv: Object.keys(env), timeoutMs: ms, ...(input ? { input } : {}) };
    return runGit(exec, [...GP, ...args], go);
  };
}

/** `_load_repo_policy(base_tip=tip)`; `unknown` collects the option keys Python drops. */
export function tipFields(p: Policy, unknown: string[][] = []): ld.TipPolicy {
  if (!p.found) return ET;
  if (p.invalidFields.has("Skill-version")) defer("Skill-version");
  const parsed: Record<string, ld.Json> = {};
  const lanes = p.fields.has("Retro lanes");
  wrapDefer(() => {
    for (const [k, raw] of Array.from(p.fields)) {
      if (k === "Skill-version" && declaredMinimum(p) === undefined) defer(k);
      parsed[k] = k === "Skill-version" ? raw : tipField(k, raw, lanes, unknown);
    }
  });
  const [errors, invalidFields] = [[...p.errors], [...p.invalidFields]];
  const r = { errors, invalidFields, sourceRel: p.source ?? null };
  return { ...ET, ...r, fields: Object.fromEntries(p.fields), parsed };
}

/** With `env`, the policy also carries `diagnostics`: its warnings and the version hold. */
export function readTip(
  d: string,
  t: string,
  g: rev.Git,
  to: boolean,
  env?: Env["env"],
): ld.TipPolicy | null {
  try {
    const [p, unknown]: [Policy, string[][]] = [rev.policyAtCommit(d, t, g), []];
    const tip = tipFields(p, unknown);
    if (env === undefined || !p.found) return tip;
    serializable(tip);
    const { warnings, hold } = policyDiagnostics(d, p, unknown, env);
    return { ...tip, warnings, skillHold: hold };
  } catch (e) {
    if (!(e instanceof f.PyValueError)) throw e;
    if (to && g(["cat-file", "-t", t]).code === GIT_TIMEOUT_CODE) throw new ld.LandingTimeout("t");
    return null;
  }
}

export function nodeTargetReader(o: Env, root: string, as: YamlMap, emit: Emit): ld.TargetReader {
  const git = ld.faithfulGit(nodeCheckoutGit(o, root), root);
  const rem = f.remotePorts({ exec: o.exec ?? spawnUtf8Exec, git, root, env: o.env });
  const tipPolicy = (t: string) => readTip(root, t, git, true, o.env);
  const { lsRemote, forgeRemotes } = rem;
  const ports = { lsRemote, tipPolicy, readState: nodeReadJson(o.env, o.cwd), forgeRemotes };
  return ld.targetReader({ git, root, assets: as, emit, ports });
}

const receiptTime = (o: Env) => o.clock?.monotonic() ?? p9a.nodeClock().monotonic();

export function checkReceiptDeadline(o: Env): void {
  const deadline = o.gitDeadline?.() ?? null;
  if (deadline !== null && receiptTime(o) >= deadline)
    throw new f.LandingRetry("wait-checks budget expired before writing the landing receipt");
}

/** One budget for all attempts to publish this decision. A missing observation
 * cannot be recovered by reading a newer tip during preparation. */
export function receiptProbe(o: Env, root: string, target: ld.Target): () => void {
  const { remote, branch, receiptLocalTip: expected } = target;
  const ref = `refs/remotes/${remote}/${branch}`;
  const args = ["rev-parse", "--verify", "--quiet", "--end-of-options", ref + "^{commit}"];
  let remaining = 0.5;
  const changed = () => new f.PyValueError(`${ref} changed before writing the landing receipt`);
  return () => {
    if (
      (remote ?? "") === "" ||
      (branch ?? "") === "" ||
      expected === undefined ||
      !ref.isWellFormed()
    )
      throw changed();
    if (expected !== null && !isCommitSha(expected)) throw changed();
    const start = receiptTime(o);
    const end = Math.min(start + remaining, o.gitDeadline?.() ?? Infinity);
    if (end <= start) throw changed();
    const git = nodeCheckoutGit(o, root, end);
    const result = git(args);
    const finish = receiptTime(o);
    remaining -= finish - start;
    if (finish >= end) throw changed();
    if (expected === null) {
      if (result.code !== 1 || result.stdout !== "") throw changed();
    } else if (result.code !== 0 || result.stdout !== expected + "\n") throw changed();
  };
}
