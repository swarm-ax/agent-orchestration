// Pure, read-only detection of Git attributes, drivers, filters, renormalization, and partial
// (promisor) objects without executing any driver, filter, hook, fsmonitor, or lazy fetch.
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
export type GitEffectsReport = Readonly<
  {
    isolated: boolean;
    kinds: readonly EffectKind[];
    findings: readonly GitEffectFinding[];
  } & Record<"promisor" | "renormalize", boolean>
>;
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

const SAFE_ENV = { GIT_NO_LAZY_FETCH: "1", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0" };
const FLAGS = "--no-replace-objects -c core.fsmonitor=false -c core.hooksPath=/dev/null".split(" ");
const DIFF = [
  ..."diff-tree -r --no-commit-id --no-renames --raw --no-abbrev".split(" "),
  "--ignore-submodules=none",
  "-z",
];
const ATTRS = "merge diff filter text eol ident working-tree-encoding".split(" ");
const MERGE_ATTRS = ATTRS.filter((a) => a !== "diff");
const SECTIONS = new Set("merge diff filter remote core extensions".split(" "));
const STATES = new Set(["unspecified", "set", "unset"]);
const ENC = new TextEncoder();

export function effectsGit(ctx: EffectsGitContext): Git {
  const env = { ...ctx.env, ...SAFE_ENV };
  const base = { cwd: ctx.cwd, env, keepEnv: Object.keys(env) };
  const opts = ctx.timeoutMs !== undefined ? { ...base, timeoutMs: ctx.timeoutMs } : base;
  return (a, input) =>
    runGit(ctx.exec ?? spawnUtf8Exec, [...FLAGS, ...a], input ? { ...opts, input } : opts);
}

type F = GitEffectFinding;
type Rec = Record<string, string>;
type Raw = Map<string, string | undefined>;
type Cfg = Record<"promisor" | "renormalize" | "autocrlf" | "renames", boolean> & { raw: Raw };
type Reader = (args: readonly string[], input?: Uint8Array) => GitResult | F;
type Ctx = { read: Reader; cfg: Cfg; diffDrv: boolean; env: Env | undefined };

const mk = (kind: EffectKind, detail: string, ex?: Partial<F>): F => ({ kind, detail, ...ex });
const errK = (c: Cfg): EffectKind => (c.promisor ? "partial-object" : "unreadable");
const has = (c: Cfg, k: string) => (c.raw.get(k) ?? "") !== "";
const named = (v: string) => !STATES.has(v);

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
  return {
    isolated: findings.length === 0,
    kinds: [...new Set(findings.map((f) => f.kind))].sort(),
    findings,
    promisor,
    renormalize,
  };
}

function readConfig(git: Git): Cfg | F {
  const res = git([...FLAGS, "config", "--list", "-z"]);
  if (res.code !== 0) return mk("unreadable", `git config failed (${res.code})`);
  const raw: Raw = new Map();
  for (const e of res.stdout.split("\0")) {
    const nl = e.indexOf("\n");
    const [k, v] = nl === -1 ? [e, undefined] : [e.slice(0, nl), e.slice(nl + 1)];
    if (!SECTIONS.has(k.slice(0, Math.max(0, k.indexOf("."))))) continue;
    if (e.includes("\uFFFD")) return mk("unreadable", `non-utf8 config ${k}`);
    raw.set(k, v);
  }
  const low = (k: string) => (raw.get(k) ?? "").trim().toLowerCase();
  const ren = raw.has("merge.renormalize") ? parseBool(raw.get("merge.renormalize")) : false;
  if (ren === undefined) return mk("unreadable", "invalid merge.renormalize");
  const isP = ([k, v]: [string, string | undefined]) =>
    k.startsWith("remote.") && k.endsWith(".promisor") && parseBool(v) !== false;
  const promisor = low("extensions.partialclone") !== "" || [...raw].some(isP);
  const ac = raw.has("core.autocrlf") && parseBool(raw.get("core.autocrlf")) === true;
  const rk = raw.has("merge.renames") ? "merge.renames" : "diff.renames";
  const renOn =
    !raw.has(rk) || ["copy", "copies"].includes(low(rk)) || parseBool(raw.get(rk)) !== false;
  return {
    raw,
    promisor,
    renormalize: ren,
    autocrlf: low("core.autocrlf") === "input" || ac,
    renames: renOn,
  };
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

function runOk(ctx: Ctx, args: readonly string[], label: string, input?: Uint8Array, utf8 = false) {
  const res = ctx.read(args, input);
  if ("kind" in res) return res;
  if (res.code !== 0) return mk(errK(ctx.cfg), `${label} failed (${res.code})`);
  return utf8 && res.stdout.includes("\uFFFD") ? mk("unreadable", `non-utf8 ${label}`) : res;
}

const keepBlob = (m: string, o: string) => m !== "000000" && m !== "160000" && isCommitSha(o);

function readDiff(ctx: Ctx, a: string, b: string, oids: Set<string>) {
  const res = runOk(ctx, [...DIFF, a, b, "--"], "diff-tree", undefined, true);
  if ("kind" in res) return res;
  const fields = res.stdout === "" ? [] : res.stdout.split("\0");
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
    const ls = runOk(ctx, ["ls-tree", "-z", rev, "--", ...attrs], "ls-tree");
    if ("kind" in ls) return [ls];
    for (const row of ls.stdout.split("\0")) {
      const [, type = "", oid = ""] = row.slice(0, Math.max(0, row.indexOf("\t"))).split(" ");
      if (type === "blob" && isCommitSha(oid)) check.add(oid);
    }
  }
  const list = [...check];
  if (list.length === 0) return [];
  const res = runOk(
    ctx,
    ["cat-file", "--batch-check=%(objectname) %(objecttype)"],
    "cat-file",
    ENC.encode(list.join("\n") + "\n"),
  );
  if ("kind" in res) return [res];
  const lines = (res.stdout.endsWith("\n") ? res.stdout.slice(0, -1) : res.stdout).split("\n");
  if (lines.length !== list.length) return [mk("partial-object", "truncated cat-file")];
  return list.flatMap((oid, i) =>
    (lines[i] ?? "") === "" || (lines[i] ?? "").endsWith(" missing")
      ? [mk("partial-object", `missing ${oid}`, { oid })]
      : [],
  );
}

function readAttrs(ctx: Ctx, src: string, paths: string[]) {
  const args = ["check-attr", ...(src ? [`--source=${src}`] : []), "-z", "--stdin", ...ATTRS];
  const res = runOk(ctx, args, "check-attr", ENC.encode(paths.join("\0") + "\0"), true);
  if ("kind" in res) return res;
  const fields = res.stdout.split("\0");
  if (fields.pop() !== "" || fields.length !== paths.length * ATTRS.length * 3)
    return mk("unreadable", "malformed check-attr");
  const map = new Map<string, Rec>();
  for (let i = 0; i < fields.length; i += 3) {
    const [p = "", a = "", v = ""] = [fields[i], fields[i + 1], fields[i + 2]];
    const rec = map.get(p) ?? {};
    rec[a] = v;
    map.set(p, rec);
  }
  return map;
}

const hasFlt = (c: Cfg, f: string) =>
  ["clean", "smudge", "process"].some((k) => has(c, `filter.${f}.${k}`)) ||
  (c.raw.has(`filter.${f}.required`) && parseBool(c.raw.get(`filter.${f}.required`)) !== false);

const hasConv = (c: Cfg, r: Rec, flt: boolean) => {
  const t = r["text"] ?? "unspecified";
  const a = [
    flt,
    t === "set",
    t === "auto",
    r["ident"] === "set",
    named(r["eol"] ?? "unspecified"),
  ];
  return (
    a.some(Boolean) ||
    named(r["working-tree-encoding"] ?? "unspecified") ||
    (c.autocrlf && t !== "unset")
  );
};

function evalRec(ctx: Ctx, path: string, r: Rec, merge: boolean, out: F[]) {
  const { cfg, diffDrv } = ctx;
  const [m, d, f] = [
    r["merge"] ?? "unspecified",
    r["diff"] ?? "unspecified",
    r["filter"] ?? "unspecified",
  ];
  const add = (k: EffectKind, det: string, ex?: Partial<F>) => out.push(mk(k, det, ex));
  if (merge && m !== "set" && m !== "unset") {
    const drv = m === "unspecified" ? (cfg.raw.get("merge.default") ?? "") : m;
    if (drv !== "" && has(cfg, `merge.${drv}.driver`))
      add("merge-driver", `${path}: merge ${drv}`, { path, attribute: "merge", driver: drv });
  }
  const flt = named(f) && hasFlt(cfg, f);
  if (flt) add("filter", `${path}: filter ${f}`, { path, attribute: "filter", driver: f });
  if (merge && cfg.renormalize && hasConv(cfg, r, flt))
    add("renormalize", `${path}: renormalize`, { path });
  const isD =
    diffDrv && named(d) && (has(cfg, `diff.${d}.command`) || has(cfg, `diff.${d}.textconv`));
  if (isD) add("diff-driver", `${path}: diff ${d}`, { path, attribute: "diff", driver: d });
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
  const ext = has(ctx.cfg, "diff.external") || (ctx.env?.["GIT_EXTERNAL_DIFF"] ?? "") !== "";
  if (ctx.diffDrv && ext) out.push(mk("diff-driver", "diff.external", { driver: "diff.external" }));
  const tables: Map<string, Rec>[] = [];
  for (const src of new Set(["", ...revs])) {
    const tbl = readAttrs(ctx, src, paths);
    if ("kind" in tbl) return [...out, tbl];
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

function evalDiff(ctx: Ctx, a: string, b: string, revs: readonly string[], allMerge: boolean) {
  const oids = new Set<string>();
  const diff = readDiff(ctx, a, b, oids);
  if ("kind" in diff) return [diff];
  const paths = [...diff.keys()].sort();
  return evalAll(ctx, revs, oids, paths, allMerge ? new Set(paths) : new Set());
}

function analyzeReplay(ctx: Ctx, mb: string, ours: string, theirs: string, target?: string) {
  const revs = target !== undefined ? [mb, ours, theirs, target] : [mb, ours, theirs];
  const oids = new Set<string>();
  const left = readDiff(ctx, mb, ours, oids);
  if ("kind" in left) return [left];
  const right = readDiff(ctx, mb, theirs, oids);
  if ("kind" in right) return [right];
  const extra = target !== undefined ? readDiff(ctx, ours, target, oids) : undefined;
  if (extra !== undefined && "kind" in extra) return [extra];
  const paths = [
    ...new Set([...left.keys(), ...right.keys(), ...(extra ? extra.keys() : [])]),
  ].sort();
  const cands = new Set([...left.keys()].filter((p) => right.has(p)));
  const hasDel = (m: Map<string, string>) => [...m.values()].includes("D");
  if (ctx.cfg.renames && left.size > 0 && right.size > 0 && (hasDel(left) || hasDel(right)))
    for (const [p, s] of [...left, ...right]) if (s === "A") cands.add(p);
  return evalAll(ctx, revs, oids, paths, cands);
}

function runWith(git: Git, revs: readonly string[], opts: Opts, fn: (c: Ctx) => F[]) {
  if (revs.some((s) => !isCommitSha(s)))
    return makeReport([mk("unreadable", "invalid SHA")], false, false);
  const cfg = readConfig(git);
  if ("kind" in cfg) return makeReport([cfg], false, false);
  const ctx: Ctx = {
    read: makeReader(git, cfg.promisor),
    cfg,
    diffDrv: opts.includeDiffDrivers ?? true,
    env: opts.env,
  };
  return makeReport(fn(ctx), cfg.promisor, cfg.renormalize);
}

export function detectReplayEffects(git: Git, input: ReplayEffectsInput): GitEffectsReport {
  const { mergeBase: mb, ours, theirs, target } = input;
  const revs = target !== undefined ? [mb, ours, theirs, target] : [mb, ours, theirs];
  return runWith(git, revs, input, (c) => analyzeReplay(c, mb, ours, theirs, target));
}

export function detectMergeCommitEffects(
  git: Git,
  input: MergeCommitEffectsInput,
): GitEffectsReport {
  return runWith(git, input.commits, input, (ctx) =>
    input.commits.flatMap((sha) => {
      const rev = runOk(ctx, ["rev-list", "--parents", "-n", "1", sha], "rev-list");
      if ("kind" in rev) return [rev];
      const parents = rev.text.trim().split(" ").slice(1).filter(Boolean);
      if (parents.length !== 2) return [mk("unreadable", `expected 2-parent merge ${sha}`)];
      const [p1 = "", p2 = ""] = parents;
      const mb = ctx.read(["merge-base", "--all", p1, p2]);
      if ("kind" in mb) return [mb];
      if (mb.code !== 0 && mb.code !== 1)
        return [mk(errK(ctx.cfg), `merge-base failed for ${sha}`)];
      const bases = mb.code === 0 ? mb.text.trim().split("\n").filter(isCommitSha) : [];
      return bases.length === 1 && bases[0] !== undefined
        ? analyzeReplay(ctx, bases[0], p1, p2, sha)
        : evalDiff(ctx, p1, p2, [...bases, p1, p2, sha], true);
    }),
  );
}

export function detectDiffEffects(git: Git, input: DiffEffectsInput): GitEffectsReport {
  const revs = [input.from, input.to];
  return runWith(git, revs, input, (c) => evalDiff(c, input.from, input.to, revs, false));
}
