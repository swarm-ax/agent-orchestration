// Pure, read-only detection of Git attributes, drivers, filters, renormalization, and partial
// (promisor) objects without executing any driver, filter, hook, fsmonitor, or lazy fetch.
// Consumer limits: lazy fetch of an index-only .gitattributes by check-attr, and
// diff.submodule=diff invoking a submodule's diff.external.
import { existsSync } from "node:fs";

import { GIT_TIMEOUT_CODE, runGit, spawnUtf8Exec } from "../../core/entry.ts";
import type { Exec, GitResult } from "../../core/entry.ts";
import { isCommitSha, type Git } from "../review/refs.ts";

export type EffectKind =
  | "attributes-differ"
  | "merge-driver"
  | "diff-driver"
  | "filter"
  | "renormalize"
  | "partial-object"
  | "unreadable";
export type Env = Readonly<Record<string, string | undefined>>;
type Field = "path" | "attribute" | "driver" | "oid";
export type GitEffectFinding = Readonly<
  { kind: EffectKind; detail: string } & Partial<Record<Field, string>>
>;
export type GitEffectsReport = Readonly<{
  isolated: boolean;
  kinds: readonly EffectKind[];
  findings: readonly GitEffectFinding[];
  promisor: boolean;
  renormalize: boolean;
}>;
export type EffectsGitContext = Readonly<{
  cwd: string;
  env: Env;
  exec?: Exec;
  timeoutMs?: number;
}>;
type Opts = Readonly<{ includeDiffDrivers?: boolean | undefined; env?: Env | undefined }>;
export type ReplayEffectsInput = Opts &
  Readonly<{ mergeBase: string; ours: string; theirs: string; target?: string }>;
export type MergeCommitEffectsInput = Opts & Readonly<{ commits: readonly string[] }>;
export type DiffEffectsInput = Opts & Readonly<{ from: string; to: string }>;

const SAFE_ENV = {
  GIT_NO_LAZY_FETCH: "1",
  GIT_ALLOW_PROTOCOL: "",
  GIT_OPTIONAL_LOCKS: "0",
  GIT_TRACE2: "0",
  GIT_TRACE2_PERF: "0",
  GIT_TRACE2_EVENT: "0",
};
const SCRUB_A = "GIT_REDIRECT_STDOUT GIT_REDIRECT_STDERR GIT_SSH GIT_SSH_COMMAND";
const SCRUB_ENV = new Set(`${SCRUB_A} GIT_PROXY_COMMAND GIT_EXTERNAL_DIFF`.split(" "));
const F_A = "--no-replace-objects --literal-pathspecs -c core.fsmonitor=false";
const FLAGS = `${F_A} -c core.hooksPath=/dev/null`.split(" ");
const DIFF_A = "diff-tree -r --no-commit-id --no-renames --raw --no-abbrev";
const DIFF = `${DIFF_A} --ignore-submodules=none -z`.split(" ");
const RS_A = "rev-parse --show-prefix --is-bare-repository --is-inside-git-dir";
const REPO_STATE = `${RS_A} --path-format=absolute --git-path info/grafts`.split(" ");
const ATTRS = "merge diff filter text crlf eol ident working-tree-encoding".split(" ");
const MERGE_ATTRS = ATTRS.filter((a) => a !== "diff");
const SECTIONS = new Set("merge diff filter remote core extensions".split(" "));
const ENC = new TextEncoder();
const DEC = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const BOUND_ENV = new WeakMap<Git, Env>();

export function effectsGit(ctx: EffectsGitContext): Git {
  const scrubbed: Record<string, string | undefined> = {};
  for (const [k, v] of Object.entries(ctx.env))
    if (!k.startsWith("GIT_TRACE") && !SCRUB_ENV.has(k)) scrubbed[k] = v;
  const env = { ...scrubbed, ...SAFE_ENV };
  const base = { cwd: ctx.cwd, env, keepEnv: Object.keys(env) };
  const opts = ctx.timeoutMs !== undefined ? { ...base, timeoutMs: ctx.timeoutMs } : base;
  const git: Git = (a, input) =>
    runGit(ctx.exec ?? spawnUtf8Exec, [...FLAGS, ...a], input ? { ...opts, input } : opts);
  BOUND_ENV.set(git, Object.freeze({ ...ctx.env }));
  return git;
}

type F = GitEffectFinding;
type Rec = Record<string, string>;
type Raw = Map<string, Array<string | undefined>>;
type Cfg = Record<"promisor" | "renormalize" | "autocrlf" | "renames", boolean> & { raw: Raw };
type Reader = (args: readonly string[], input?: Uint8Array) => GitResult | F;
type Ctx = { read: Reader; cfg: Cfg; diffDrv: boolean; env: Env };

const mk = (kind: EffectKind, detail: string, ex?: Partial<F>): F => ({ kind, detail, ...ex });
const errK = (c: Cfg): EffectKind => (c.promisor ? "partial-object" : "unreadable");
const vals = (c: Cfg, k: string) =>
  (c.raw.get(k) ?? []).filter((v): v is string => v !== undefined);
const has = (c: Cfg, k: string) => vals(c, k).some((v) => v !== "");
const utf8 = (b: Uint8Array) => {
  try {
    return DEC.decode(b);
  } catch {
    return undefined;
  }
};

function splitNul(bytes: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  for (let start = 0, i = 0; i < bytes.length; i++)
    if (bytes[i] === 0) {
      out.push(bytes.subarray(start, i));
      start = i + 1;
    }
  return out;
}

function parseBool(v: string | undefined): boolean | undefined {
  const low = (v ?? "true").trim().toLowerCase();
  if (["true", "yes", "on"].includes(low)) return true;
  if (["false", "no", "off", ""].includes(low)) return false;
  return Number.isInteger(Number(low)) ? Number(low) !== 0 : undefined;
}

function makeReport(list: readonly F[], promisor: boolean, renormalize: boolean): GitEffectsReport {
  const seen = new Set<string>();
  const findings = list.filter((f) => {
    const k = [f.kind, f.path ?? "", f.attribute ?? "", f.driver ?? "", f.oid ?? ""].join("\0");
    return seen.has(k) ? false : (seen.add(k), true);
  });
  const seenKinds = new Set<EffectKind>();
  for (const f of findings) seenKinds.add(f.kind);
  const kinds: EffectKind[] = [];
  for (const k of seenKinds) kinds.push(k);
  kinds.sort();
  return { isolated: findings.length === 0, kinds, findings, promisor, renormalize };
}

function checkEnv(git: Git, opts: Opts): { env: Env } | F {
  const [bound, diffDrv] = [BOUND_ENV.get(git), opts.includeDiffDrivers ?? true];
  if (bound !== undefined && opts.env !== undefined && bound !== opts.env)
    for (const k of new Set([...Object.keys(bound), ...Object.keys(opts.env)]))
      if (bound[k] !== opts.env[k])
        return mk("unreadable", `env.${k} differs from bound effectsGit`);
  const env = opts.env ?? bound;
  if (env === undefined) return mk("unreadable", "unbound git without env");
  if (env["GIT_CONFIG"] !== undefined) return mk("unreadable", "GIT_CONFIG hides repo config");
  for (const k of ["GIT_ATTR_SOURCE", "GIT_GRAFT_FILE", "GIT_REPLACE_REF_BASE", "GIT_SHALLOW_FILE"])
    if ((env[k] ?? "") !== "") return mk("unreadable", `${k} set`);
  if (diffDrv && (env["GIT_DIFF_OPTS"] ?? "") !== "") return mk("unreadable", "GIT_DIFF_OPTS set");
  return { env };
}

function parseConfig(bytes: Uint8Array): { raw: Raw; ok: boolean } | F {
  if (bytes.length > 0 && bytes[bytes.length - 1] !== 0)
    return mk("unreadable", "unterminated config");
  const fields = splitNul(bytes);
  if (fields.length % 2 !== 0) return mk("unreadable", "malformed git config");
  const raw: Raw = new Map();
  let [seenLocal, seenGuard] = [false, false];
  for (let i = 0; i < fields.length; i += 2) {
    const [scope, entry] = [utf8(fields[i] ?? new Uint8Array()), fields[i + 1] ?? new Uint8Array()];
    if (scope === undefined) return mk("unreadable", "non-utf8 config scope");
    if (scope === "local") seenLocal = true;
    const nl = entry.indexOf(10);
    const key = utf8(nl === -1 ? entry : entry.subarray(0, nl));
    if (key === undefined) return mk("unreadable", "non-utf8 config key");
    if (scope === "command" && key === "core.fsmonitor") seenGuard = true;
    if (!SECTIONS.has(key.slice(0, Math.max(0, key.indexOf("."))))) continue;
    const val = nl === -1 ? undefined : utf8(entry.subarray(nl + 1));
    if (nl !== -1 && val === undefined) return mk("unreadable", `non-utf8 config ${key}`);
    const list = raw.get(key) ?? [];
    list.push(val);
    raw.set(key, list);
  }
  return { raw, ok: seenLocal && seenGuard };
}

function readConfig(git: Git): Cfg | F {
  const res = git([...FLAGS, "config", "--list", "--show-scope", "-z"]);
  if (res.code !== 0) return mk("unreadable", `git config failed (${res.code})`);
  const parsed = parseConfig(res.stdoutBytes);
  if ("kind" in parsed) return parsed;
  if (!parsed.ok) return mk("unreadable", "git config did not read repository scopes");
  const { raw } = parsed;
  const renVals = (raw.get("merge.renormalize") ?? []).map(parseBool);
  if (renVals.includes(undefined)) return mk("unreadable", "invalid merge.renormalize");
  const isPromKey = (k: string) =>
    k === "extensions.partialclone" ||
    (k.startsWith("remote.") && (k.endsWith(".promisor") || k.endsWith(".partialclonefilter")));
  let promisor = false;
  for (const k of raw.keys()) if (isPromKey(k)) promisor = true;
  const autocrlf = (raw.get("core.autocrlf") ?? []).some(
    (v) => (v ?? "").trim().toLowerCase() === "input" || parseBool(v) === true,
  );
  const renKeys = [...(raw.get("merge.renames") ?? []), ...(raw.get("diff.renames") ?? [])];
  const renames =
    renKeys.length === 0 ||
    renKeys.some(
      (v) => ["copy", "copies"].includes((v ?? "").trim().toLowerCase()) || parseBool(v) !== false,
    );
  return { raw, promisor, renormalize: renVals.includes(true), autocrlf, renames };
}

function makeReader(git: Git, promisor: boolean): Reader {
  let noLazy = true;
  return (args, input) => {
    if (!noLazy && promisor) return mk("partial-object", "git lacks --no-lazy-fetch");
    const run = (f: readonly string[]) => git([...FLAGS, ...f, ...args], input);
    let res = run(noLazy ? ["--no-lazy-fetch"] : []);
    if (noLazy && res.code === 129 && res.stderr.includes("no-lazy-fetch")) {
      noLazy = false;
      if (promisor) return mk("partial-object", "git lacks --no-lazy-fetch");
      res = run([]);
    }
    return res.code === GIT_TIMEOUT_CODE ? mk("unreadable", `git ${args[0] ?? ""} timed out`) : res;
  };
}

function runText(ctx: Ctx, args: readonly string[], label: string, input?: Uint8Array): string | F {
  const res = ctx.read(args, input);
  if ("kind" in res) return res;
  if (res.code !== 0) return mk(errK(ctx.cfg), `${label} failed (${res.code})`);
  return utf8(res.stdoutBytes) ?? mk("unreadable", `non-utf8 ${label}`);
}

function checkRepoState(ctx: Ctx): F | undefined {
  const state = runText(ctx, REPO_STATE, "rev-parse");
  if (typeof state !== "string") return state;
  const lines = (state.endsWith("\n") ? state.slice(0, -1) : state).split("\n");
  if (lines.length !== 4) return mk("unreadable", "malformed rev-parse repo state");
  const [prefix = "", bare = "", inside = "", graftPath = ""] = lines;
  if (prefix !== "") return mk("unreadable", `cwd is in subdirectory ${prefix}`);
  if (bare !== "true" && inside !== "false") return mk("unreadable", "cwd is inside .git");
  if (graftPath !== "" && existsSync(graftPath)) return mk("unreadable", "graft file present");
  const rep = runText(ctx, ["for-each-ref", "--count=1", "refs/replace/"], "for-each-ref");
  if (typeof rep !== "string") return rep;
  return rep !== "" ? mk("unreadable", "replace refs present") : undefined;
}

const keepBlob = (m: string, o: string) => m !== "000000" && m !== "160000" && isCommitSha(o);

function readDiff(ctx: Ctx, a: string, b: string, oids: Set<string>) {
  const text = runText(ctx, [...DIFF, a, b, "--"], "diff-tree");
  if (typeof text !== "string") return text;
  const fields = text === "" ? [] : text.split("\0");
  if ((fields.length > 0 && fields.pop() !== "") || fields.length % 2 !== 0)
    return mk("unreadable", "malformed diff-tree");
  const out = new Map<string, string>();
  for (let i = 0; i < fields.length; i += 2) {
    const [meta = "", path = ""] = [fields[i], fields[i + 1]];
    const parts = meta.startsWith(":") ? meta.slice(1).split(" ") : [];
    const [m1 = "", m2 = "", o1 = "", o2 = "", st = ""] = parts;
    if (st === "" || path === "") return mk("unreadable", "malformed diff-tree record");
    out.set(path, st);
    if (keepBlob(m1, o1)) oids.add(o1);
    if (keepBlob(m2, o2)) oids.add(o2);
  }
  return out;
}

function checkPromisor(ctx: Ctx, revs: readonly string[], oids: Set<string>, paths: string[]): F[] {
  const attrs = new Set([".gitattributes"]);
  for (const p of paths)
    for (let i = p.indexOf("/"); i !== -1; i = p.indexOf("/", i + 1))
      attrs.add(`${p.slice(0, i)}/.gitattributes`);
  const check = new Set(oids);
  for (const rev of revs.filter(isCommitSha)) {
    check.add(rev);
    const ls = runText(ctx, ["ls-tree", "-z", rev, "--", ...attrs], "ls-tree");
    if (typeof ls !== "string") return [ls];
    for (const row of ls.split("\0")) {
      const [, type = "", oid = ""] = row.slice(0, Math.max(0, row.indexOf("\t"))).split(" ");
      if (type === "blob" && isCommitSha(oid)) check.add(oid);
    }
  }
  const list: string[] = [];
  for (const o of check) list.push(o);
  if (list.length === 0) return [];
  const batch = ["cat-file", "--batch-check=%(objectname) %(objecttype)"];
  const out = runText(ctx, batch, "cat-file", ENC.encode(list.join("\n") + "\n"));
  if (typeof out !== "string") return [out];
  const lines = (out.endsWith("\n") ? out.slice(0, -1) : out).split("\n");
  if (lines.length !== list.length) return [mk("partial-object", "truncated cat-file")];
  return list.flatMap((oid, i) =>
    (lines[i] ?? "") === "" || (lines[i] ?? "").endsWith(" missing")
      ? [mk("partial-object", `missing ${oid}`, { oid })]
      : [],
  );
}

function readAttrs(ctx: Ctx, src: string, paths: string[]) {
  const args = ["check-attr", ...(src ? [`--source=${src}`] : []), "-z", "--stdin", ...ATTRS];
  const out = runText(ctx, args, "check-attr", ENC.encode(paths.join("\0") + "\0"));
  if (typeof out !== "string") return out;
  const fields = out.split("\0");
  if (fields.pop() !== "" || fields.length !== paths.length * ATTRS.length * 3)
    return mk("unreadable", "malformed check-attr");
  const map = new Map<string, Rec>();
  for (let pi = 0; pi < paths.length; pi++) {
    const rec: Rec = {};
    for (let ai = 0; ai < ATTRS.length; ai++) {
      const idx = (pi * ATTRS.length + ai) * 3;
      if (fields[idx] !== paths[pi] || fields[idx + 1] !== ATTRS[ai])
        return mk("unreadable", "check-attr path mismatch");
      rec[ATTRS[ai] ?? ""] = fields[idx + 2] ?? "";
    }
    map.set(paths[pi] ?? "", rec);
  }
  return map;
}

const hasFlt = (c: Cfg, f: string) =>
  ["clean", "smudge", "process"].some((k) => has(c, `filter.${f}.${k}`)) ||
  (c.raw.get(`filter.${f}.required`) ?? []).some((v) => parseBool(v) !== false);

const hasConv = (c: Cfg, r: Rec, flt: boolean) => {
  const t = r["text"] ?? "unspecified";
  const sv = (k: string) => !["unspecified", "unset"].includes(r[k] ?? "unspecified");
  const a = flt || t === "set" || t === "auto" || r["ident"] === "set";
  return (
    a || sv("crlf") || sv("eol") || sv("working-tree-encoding") || (c.autocrlf && t !== "unset")
  );
};

function evalRec(ctx: Ctx, path: string, r: Rec, merge: boolean, out: F[]) {
  const { cfg, diffDrv } = ctx;
  const g = (k: string) => r[k] ?? "unspecified";
  const [m, d, f] = [g("merge"), g("diff"), g("filter")];
  const add = (k: EffectKind, det: string, ex?: Partial<F>) => out.push(mk(k, det, ex));
  if (merge) {
    const drvs = m === "unspecified" ? [m, ...vals(cfg, "merge.default")] : [m];
    for (const drv of new Set(drvs))
      if (has(cfg, `merge.${drv}.driver`))
        add("merge-driver", `${path}: merge ${drv}`, { path, attribute: "merge", driver: drv });
  }
  const flt = hasFlt(cfg, f);
  if (flt) add("filter", `${path}: filter ${f}`, { path, attribute: "filter", driver: f });
  if (merge && cfg.renormalize && hasConv(cfg, r, flt))
    add("renormalize", `${path}: renormalize`, { path });
  if (diffDrv && (has(cfg, `diff.${d}.command`) || has(cfg, `diff.${d}.textconv`)))
    add("diff-driver", `${path}: diff ${d}`, { path, attribute: "diff", driver: d });
}

function evalAll(
  ctx: Ctx,
  revs: readonly string[],
  oids: Set<string>,
  paths: string[],
  cands: Set<string>,
) {
  const out = ctx.cfg.promisor ? checkPromisor(ctx, revs, oids, paths) : [];
  if (paths.length === 0) return out;
  const ext = has(ctx.cfg, "diff.external") || (ctx.env["GIT_EXTERNAL_DIFF"] ?? "") !== "";
  if (ctx.diffDrv && ext) out.push(mk("diff-driver", "diff.external", { driver: "diff.external" }));
  const tables: Map<string, Rec>[] = [];
  for (const src of new Set(["", ...revs])) {
    const tbl = readAttrs(ctx, src, paths);
    if (!(tbl instanceof Map)) return [...out, tbl];
    tables.push(tbl);
  }
  for (const path of paths) {
    const recs = tables.map((t) => t.get(path) ?? {});
    for (const attribute of ctx.diffDrv ? ATTRS : MERGE_ATTRS)
      if (new Set(recs.map((r) => r[attribute] ?? "unspecified")).size > 1)
        out.push(mk("attributes-differ", `${path}: ${attribute} differs`, { path, attribute }));
    for (const r of recs) evalRec(ctx, path, r, cands.has(path), out);
  }
  return out;
}

function sortedKeys(maps: readonly (Map<string, string> | undefined)[]): string[] {
  const seen = new Set<string>();
  for (const m of maps) if (m !== undefined) for (const p of m.keys()) seen.add(p);
  const out: string[] = [];
  for (const p of seen) out.push(p);
  out.sort();
  return out;
}

function evalDiff(ctx: Ctx, a: string, b: string, revs: readonly string[], allMerge: boolean) {
  const oids = new Set<string>();
  const diff = readDiff(ctx, a, b, oids);
  if (!(diff instanceof Map)) return [diff];
  const paths = sortedKeys([diff]);
  return evalAll(ctx, revs, oids, paths, allMerge ? new Set(paths) : new Set());
}

function analyzeReplay(ctx: Ctx, mb: string, ours: string, theirs: string, target?: string) {
  const revs = target !== undefined ? [mb, ours, theirs, target] : [mb, ours, theirs];
  const oids = new Set<string>();
  const left = readDiff(ctx, mb, ours, oids);
  if (!(left instanceof Map)) return [left];
  const right = readDiff(ctx, mb, theirs, oids);
  if (!(right instanceof Map)) return [right];
  const extra = target !== undefined ? readDiff(ctx, ours, target, oids) : undefined;
  if (extra !== undefined && !(extra instanceof Map)) return [extra];
  const paths = sortedKeys([left, right, extra]);
  const cands = new Set<string>();
  for (const p of left.keys()) if (right.has(p)) cands.add(p);
  const hasDel = (m: Map<string, string>) => {
    for (const v of m.values()) if (v === "D") return true;
    return false;
  };
  if (ctx.cfg.renames && left.size > 0 && right.size > 0 && (hasDel(left) || hasDel(right))) {
    left.forEach((s, p) => {
      if (s === "A") cands.add(p);
    });
    right.forEach((s, p) => {
      if (s === "A") cands.add(p);
    });
  }
  return evalAll(ctx, revs, oids, paths, cands);
}

function runWith(git: Git, revs: readonly string[], opts: Opts, fn: (c: Ctx) => F[]) {
  if (revs.some((s) => !isCommitSha(s)))
    return makeReport([mk("unreadable", "invalid SHA")], false, false);
  const envCheck = checkEnv(git, opts);
  if ("kind" in envCheck) return makeReport([envCheck], false, false);
  const cfg = readConfig(git);
  if ("kind" in cfg) return makeReport([cfg], false, false);
  const ctx: Ctx = {
    read: makeReader(git, cfg.promisor),
    cfg,
    diffDrv: opts.includeDiffDrivers ?? true,
    env: envCheck.env,
  };
  const badRepo = checkRepoState(ctx);
  if (badRepo !== undefined) return makeReport([badRepo], cfg.promisor, cfg.renormalize);
  return makeReport(fn(ctx), cfg.promisor, cfg.renormalize);
}

function readMergeBases(ctx: Ctx, a: string, b: string): string[] | F {
  const mb = ctx.read(["merge-base", "--all", a, b]);
  if ("kind" in mb) return mb;
  if (mb.code !== 0 && mb.code !== 1) return mk(errK(ctx.cfg), `merge-base failed for ${a} ${b}`);
  const mbText = mb.code === 0 ? utf8(mb.stdoutBytes) : "";
  if (mbText === undefined) return mk("unreadable", `non-utf8 merge-base for ${a} ${b}`);
  return mb.code === 0 ? mbText.trim().split("\n").filter(isCommitSha) : [];
}

export function detectReplayEffects(git: Git, input: ReplayEffectsInput): GitEffectsReport {
  const { mergeBase: mb, ours, theirs, target } = input;
  const revs = target !== undefined ? [mb, ours, theirs, target] : [mb, ours, theirs];
  return runWith(git, revs, input, (c) => {
    const bases = readMergeBases(c, ours, theirs);
    if (!Array.isArray(bases)) return [bases];
    if (bases.length > 1) return [mk("unreadable", `multiple merge bases for ${ours} ${theirs}`)];
    return analyzeReplay(c, mb, ours, theirs, target);
  });
}

export function detectMergeCommitEffects(
  git: Git,
  input: MergeCommitEffectsInput,
): GitEffectsReport {
  return runWith(git, input.commits, input, (ctx) =>
    input.commits.flatMap((sha) => {
      const rev = runText(ctx, ["rev-list", "--parents", "-n", "1", sha], "rev-list");
      if (typeof rev !== "string") return [rev];
      const parents = rev.trim().split(" ").slice(1).filter(Boolean);
      if (parents.length !== 2) return [mk("unreadable", `expected 2-parent merge ${sha}`)];
      const [p1 = "", p2 = ""] = parents;
      const bases = readMergeBases(ctx, p1, p2);
      if (!Array.isArray(bases)) return [bases];
      if (bases.length > 1) return [mk("unreadable", `multiple merge bases for ${sha}`)];
      return bases[0] !== undefined
        ? analyzeReplay(ctx, bases[0], p1, p2, sha)
        : evalDiff(ctx, p1, p2, [p1, p2, sha], true);
    }),
  );
}

export function detectDiffEffects(git: Git, input: DiffEffectsInput): GitEffectsReport {
  const revs = [input.from, input.to];
  return runWith(git, revs, input, (c) => evalDiff(c, input.from, input.to, revs, false));
}
