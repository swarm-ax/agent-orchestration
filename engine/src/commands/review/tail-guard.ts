// Fail-closed ledger tail verification and relevance predicates (E1, Part of #617).
import { Buffer, isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { parseEntryLine } from "../../host/ledger.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { parseForgeItem, policyForgeRepo, policyKey } from "../landing/forge-item.ts";
import { aliasRepo, repoKey, type Aliases } from "../landing/identity.ts";
import { decodedRun, runKey } from "../shared/run-id.ts";

export const DEFAULT_TAIL_MAX_BYTES = 262_144;
const ARCHIVE_SUFFIX = pythonRegex(String.raw`^\.archive-[0-9]{16}\Z`);
const NUMS = pythonRegex(String.raw`0*([1-9][0-9]*)`, "g");
const HOST_REPO = String.raw`[a-z0-9][a-z0-9-]*\.[a-z0-9.-]+(?::[0-9]+)?/[A-Za-z0-9_.~-]+(?:/[A-Za-z0-9_.~-]+)*`;
const ITEM_REF = pythonRegex(
  String.raw`^(?:(?:#|pr-|${HOST_REPO}#)[1-9][0-9]*|https?://${HOST_REPO}/(?:(?:-/)?merge_requests|pulls?|issues)/[1-9][0-9]*(?:[/?#]\S*)?)\Z`,
  "i",
);
const VERIFIED_ID_KINDS: ReadonlySet<string> = new Set("forge pr issue".split(" "));
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;

export const ALWAYS_IRRELEVANT_EVENTS: ReadonlySet<string> = new Set(
  "usage gate quota-sample".split(" "),
);
export const REPO_REF_OPTIONAL_EVENTS: ReadonlySet<string> = new Set(
  "stalled-tick board-nudge runtime-evidence".split(" "),
);
export const SCOPED_GOVERNANCE_EVENTS: ReadonlySet<string> = new Set([
  ...REPO_REF_OPTIONAL_EVENTS,
  ..."review-round review-cap implementation self-review merge-review-chain select select-receipt select-floor dispatch-check dispatch dispatch-hold dispatch-exempt escalate retro complete failure filing report retro-upstream friction revert handback-receipt".split(
    " ",
  ),
]);
const REF_OPTIONAL: ReadonlySet<string> = new Set(["select", "select-receipt", "retro"]);
const RUN_ID_FIELDS = "run_id worker_run selection selection_run_id review_run".split(" ");
const PARENT_TEXT_FIELDS = ["parent_row_id", "amendment_of", "amends", "parent_digest"] as const;
const ID_REF_FIELDS = ["local_id", "claim", "ref"] as const;
const ID_PCT_FIELDS = ["authority", "path", "repo_path", "repo", "namespace"] as const;
const UNRESOLVED_REPOS: ReadonlySet<string> = new Set(["", ".", "..", "unknown"]);

type StatVal = bigint | number;
export type SegmentStamp = readonly [StatVal, StatVal, StatVal, StatVal, StatVal];
export type LedgerSegmentRev = readonly [name: string, stamp: SegmentStamp | null];
export type LedgerRevision = readonly LedgerSegmentRev[];
export type TailRow = Readonly<Record<string, unknown>>;
export type TailInvalidates = (row: TailRow) => boolean;
export type UnaffectedTailOptions = {
  readonly maxBytes?: number;
  readonly onTail?: (chunk: Buffer) => void;
};
export type RelevanceTarget = {
  readonly targetRepos: readonly string[];
  readonly aliases?: Aliases;
  readonly targetRefs?: readonly string[];
  readonly linkedIssues?: readonly string[];
  readonly targetNums?: readonly (string | number)[];
  readonly targetRunIds?: readonly string[];
  readonly repoTransfers?: unknown;
  readonly legacyItemRefs?: unknown;
};
type NormStamp = readonly [bigint, bigint, bigint, bigint, bigint];
type TailPlan = { offset: number; delta: number; dev: bigint; ino: bigint };
const isObj = (v: unknown): v is TailRow =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strVal = (v: unknown): string | undefined =>
  typeof v === "string" && pyStrip(v) !== "" ? v : undefined;

function normStamp(s: SegmentStamp | null): NormStamp | null {
  if (s === null) return null;
  const n = (v: StatVal): bigint =>
    typeof v === "bigint" ? v : Number.isSafeInteger(v) ? BigInt(v) : -1n;
  const [a, b, c, d, e] = [n(s[0]), n(s[1]), n(s[2]), n(s[3]), n(s[4])];
  return a >= 0n && b >= 0n && c >= 0n && d >= 0n && e >= 0n ? [a, b, c, d, e] : null;
}

export const INVALID_STAMP: SegmentStamp = [-1n, -1n, -1n, -1n, -1n];

export const sameStamp = (l: SegmentStamp | null, r: SegmentStamp | null): boolean => {
  if (l === null && r === null) return true;
  const [a, b] = [normStamp(l), normStamp(r)];
  return a !== null && b !== null && a.every((x, i) => x === b[i]);
};

export function segmentStamp(path: string): SegmentStamp | null {
  try {
    const st = fs.lstatSync(path, { bigint: true });
    return st.isFile() ? [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs] : INVALID_STAMP;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? null : INVALID_STAMP;
  }
}

export function captureLedgerRevision(activePath: string): LedgerRevision {
  const [dir, base] = [dirname(activePath), basename(activePath)];
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(`${base}.`) && ARCHIVE_SUFFIX.test(n.slice(base.length)))
      .sort();
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== "ENOENT") return [[activePath, INVALID_STAMP]];
  }
  return [
    ...names.map((n): LedgerSegmentRev => [join(dir, n), segmentStamp(join(dir, n))]),
    [activePath, segmentStamp(activePath)],
  ];
}

function readExact(fd: number, buf: Buffer, pos: number): boolean {
  for (let done = 0; done < buf.length;) {
    const n = fs.readSync(fd, buf, done, buf.length - done, pos + done);
    if (n <= 0) return false;
    done += n;
  }
  return true;
}

function hasDuplicateOrDeepJson(raw: string): boolean {
  const stack: (Set<string> | null)[] = [];
  let expectKey = false;
  for (let at = 0; at < raw.length; at++) {
    const c = raw.charCodeAt(at);
    if (c === 0x22) {
      const start = at++;
      while (at < raw.length && raw.charCodeAt(at) !== 0x22)
        at += raw.charCodeAt(at) === 0x5c ? 2 : 1;
      if (expectKey) {
        const key = JSON.parse(raw.slice(start, at + 1)) as string;
        const top = stack.at(-1);
        if (top instanceof Set) {
          if (top.has(key)) return true;
          top.add(key);
        }
        expectKey = false;
      }
    } else if (c === 0x7b || c === 0x5b) {
      if (stack.length + 1 >= 200) return true;
      stack.push(c === 0x7b ? new Set<string>() : null);
      expectKey = c === 0x7b;
    } else if (c === 0x7d || c === 0x5d) {
      stack.pop();
      expectKey = false;
    } else if (c === 0x2c) expectKey = stack.at(-1) instanceof Set;
    else if (c === 0x3a) expectKey = false;
  }
  return false;
}
function diffActive(
  b: SegmentStamp | null,
  a: SegmentStamp | null,
  maxBytes: number,
): TailPlan | null {
  const [aN, bN] = [normStamp(a), b === null ? null : normStamp(b)];
  if (aN === null || (b !== null && (bN === null || bN[0] !== aN[0] || bN[1] !== aN[1])))
    return null;
  const offset = bN === null ? 0n : bN[2];
  const delta = aN[2] - offset;
  if (delta <= 0n || delta > BigInt(maxBytes) || offset > BigInt(Number.MAX_SAFE_INTEGER))
    return null;
  return { offset: Number(offset), delta: Number(delta), dev: aN[0], ino: aN[1] };
}
function planTailRead(
  beforeRev: LedgerRevision,
  afterRev: LedgerRevision,
  activePath: string,
  maxBytes: number,
): TailPlan | "unchanged" | null {
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0 || beforeRev.length !== afterRev.length)
    return null;
  let plan: TailPlan | null = null;
  for (let i = 0; i < beforeRev.length; i++) {
    const [b, a] = [beforeRev[i], afterRev[i]];
    if (b === undefined || a === undefined || b[0] !== a[0]) return null;
    if (sameStamp(b[1], a[1])) continue;
    if (b[0] !== activePath || plan !== null) return null;
    plan = diffActive(b[1], a[1], maxBytes);
    if (plan === null) return null;
  }
  return plan ?? "unchanged";
}
export function parseDeltaRows(chunk: Buffer): TailRow[] | null {
  if (chunk.length === 0 || chunk[chunk.length - 1] !== 0x0a || !isUtf8(chunk)) return null;
  const text = chunk.toString("utf8").replaceAll("\r\n", "\n");
  if (text.includes("\r")) return null;
  const rows: TailRow[] = [];
  for (const line of text.slice(0, -1).split("\n")) {
    if (parseEntryLine(line, true) === undefined) continue;
    if (hasDuplicateOrDeepJson(line)) return null;
    rows.push(JSON.parse(line) as TailRow);
  }
  return rows;
}
/** Verifies all 5 fail-closed physical guarantees (design §2.1) over `[offset, afterSize)`. */
export function unaffectedTail(
  beforeRev: LedgerRevision,
  afterRev: LedgerRevision,
  activePath: string,
  invalidates: TailInvalidates,
  opts?: UnaffectedTailOptions,
): boolean {
  const plan = planTailRead(
    beforeRev,
    afterRev,
    activePath,
    opts?.maxBytes ?? DEFAULT_TAIL_MAX_BYTES,
  );
  if (plan === "unchanged") return true;
  if (plan === null) return false;
  let fd: number | undefined;
  try {
    fd = fs.openSync(activePath, O_RDONLY | O_NOFOLLOW | O_NONBLOCK);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.dev !== plan.dev || st.ino !== plan.ino) return false;
    if (st.size < BigInt(plan.offset) + BigInt(plan.delta)) return false;
    if (plan.offset > 0) {
      const prev = Buffer.allocUnsafe(1);
      if (!readExact(fd, prev, plan.offset - 1) || prev[0] !== 0x0a) return false;
    }
    const chunk = Buffer.allocUnsafe(plan.delta);
    const rows = readExact(fd, chunk, plan.offset) ? parseDeltaRows(chunk) : null;
    if (rows === null || rows.some((row) => invalidates(row))) return false;
    opts?.onTail?.(chunk);
    return true;
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function addNums(raw: string, out: Set<string>): void {
  for (const m of raw.matchAll(NUMS)) if (m[1] !== undefined) out.add(m[1]);
}

function addRefKeys(raw: string, local: Set<string>, forge: Set<string>, nums: Set<string>): void {
  const s = pyStrip(raw);
  if (s === "") return;
  addNums(s, nums);
  local.add(s).add(s.toLowerCase());
  const c = cleanRef(s);
  if (c !== null) local.add(c).add(c.toLowerCase());
  const item = parseForgeItem(s);
  if (item !== undefined) forge.add(policyKey(item));
}

function addIdRefs(id: TailRow, local: Set<string>, forge: Set<string>, nums: Set<string>): void {
  const item =
    typeof id.item_id === "number" && Number.isSafeInteger(id.item_id) && id.item_id > 0
      ? String(id.item_id)
      : strVal(id.item_id);
  if (item !== undefined) addRefKeys(item, local, forge, nums);
  const [auth, p] = [strVal(id.authority), strVal(id.path) ?? strVal(id.repo_path)];
  const repo = auth !== undefined && p !== undefined ? `${auth}/${p}` : strVal(id.repo);
  if (item !== undefined && repo !== undefined)
    forge.add(`${policyForgeRepo(repo, "443")}#${item}`);
  for (const k of ID_REF_FIELDS) addRefKeys(strVal(id[k]) ?? "", local, forge, nums);
}

function hasActiveConfig(v: unknown): boolean {
  if (v === undefined || v === null || v === false) return false;
  if (v instanceof Map) return v.size > 0;
  if (Array.isArray(v)) return v.length > 0;
  if (typeof v === "string") return pyStrip(v) !== "";
  return !isObj(v) || Object.keys(v).length > 0;
}

const hitSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  [...a].some((x) => b.has(x));
const hitSub = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean => {
  for (const x of a) for (const y of b) if (x.includes(y) || y.includes(x)) return true;
  return false;
};
const runForms = (raw: string): string[] => {
  const s = pyStrip(raw);
  const k = s === "" ? undefined : runKey(s);
  return s === "" ? [] : k === undefined ? [s] : [s, k, decodedRun(k)];
};
const hitRun = (v: unknown, runs: ReadonlySet<string>): boolean =>
  runForms(strVal(v) ?? "").some((x) => runs.has(x));
const matchesRun = (row: TailRow, runs: ReadonlySet<string>): boolean =>
  runs.size > 0 &&
  (RUN_ID_FIELDS.some((f) => hitRun(row[f], runs)) ||
    (Array.isArray(row.resolves) && row.resolves.some((x) => hitRun(x, runs))));
const mkRefSets = (): [Set<string>, Set<string>, Set<string>] => [new Set(), new Set(), new Set()];
const hasPct = (v: unknown): boolean => typeof v === "string" && v.includes("%");
const idHasPct = (id: TailRow): boolean =>
  hasPct(id.item_id) ||
  ID_REF_FIELDS.some((k) => hasPct(id[k])) ||
  ID_PCT_FIELDS.some((k) => hasPct(id[k]));

function extractRowRefs(row: TailRow, ref: string | undefined, id: TailRow | undefined) {
  const [rN, rL, rF] = mkRefSets();
  let pct = hasPct(ref) || (id !== undefined && idHasPct(id));
  addRefKeys(ref ?? "", rL, rF, rN);
  if (id !== undefined) addIdRefs(id, rL, rF, rN);
  if (Array.isArray(row.linked_issues))
    for (const it of row.linked_issues)
      if (typeof it === "string") {
        if (it.includes("%")) pct = true;
        addRefKeys(it, rL, rF, rN);
      }
  return { rN, rL, rF, pct };
}

const isNumericItemRef = (ref: string | undefined, id?: TailRow): boolean =>
  ref !== undefined &&
  ITEM_REF.test(pyStrip(ref)) &&
  (id === undefined || (typeof id.kind === "string" && VERIFIED_ID_KINDS.has(id.kind)));
const optBad = (v: unknown, ok: boolean): boolean => v !== undefined && v !== null && !ok;
const isStrList = (v: unknown): boolean =>
  Array.isArray(v) && v.every((x) => typeof x === "string");
const badRowShape = (row: TailRow): boolean =>
  optBad(row.ref, typeof row.ref === "string") ||
  optBad(row.ref_identity, isObj(row.ref_identity)) ||
  optBad(row.linked_issues, isStrList(row.linked_issues)) ||
  optBad(row.resolves, isStrList(row.resolves));
const nonEmptyText = (v: unknown): boolean =>
  v !== undefined && v !== null && v !== false && (typeof v !== "string" || pyStrip(v) !== "");
const hasConflict = (v: unknown) =>
  v !== undefined && v !== null && v !== false && v !== 0 && v !== "";
const hasParentWitness = (row: TailRow): boolean =>
  PARENT_TEXT_FIELDS.some((k) => nonEmptyText(row[k])) || hasConflict(row.parent_conflict);
const skipOptionalRow = (ev: string, row: TailRow, ref?: string, id?: TailRow): boolean =>
  REPO_REF_OPTIONAL_EVENTS.has(ev) &&
  ref === undefined &&
  id === undefined &&
  (!Array.isArray(row.linked_issues) || row.linked_issues.length === 0);
const isResolvedRepo = (k: string): boolean => !UNRESOLVED_REPOS.has(pyStrip(k));
function repoForms(raw: string, al?: Aliases): string[] {
  const m = al === undefined ? null : aliasRepo(raw, al);
  return m === null ? [raw, repoKey(raw)] : [raw, repoKey(raw), m, repoKey(m)];
}
const sameRepo = (repo: string, ns: string | undefined, repos: ReadonlySet<string>, al?: Aliases) =>
  repoForms(repo, al).some((k) => repos.has(k)) ||
  (ns !== undefined && repoForms(ns, al).some((k) => repos.has(k)));
const matchesRef = (
  row: TailRow,
  ref: string | undefined,
  id: TailRow | undefined,
  t: { nums: Set<string>; forge: Set<string>; local: Set<string>; targetNumeric: boolean },
): boolean => {
  const { rN, rL, rF, pct } = extractRowRefs(row, ref, id);
  return (
    pct ||
    hitSet(rN, t.nums) ||
    hitSet(rF, t.forge) ||
    hitSet(rL, t.local) ||
    (!t.targetNumeric && hitSub(rL, t.local))
  );
};

const targetBlocked = (t: RelevanceTarget, repos: ReadonlySet<string>, refs: readonly string[]) =>
  hasActiveConfig(t.repoTransfers) ||
  hasActiveConfig(t.legacyItemRefs) ||
  repos.size === 0 ||
  refs.some((r) => r.includes("%"));

/** Builds a 100% fail-closed `invalidates(row)` predicate for design §2.2. */
export function createInvalidates(target: RelevanceTarget): TailInvalidates {
  const [repos, runs] = [new Set<string>(), new Set<string>()];
  const [local, forge, nums] = mkRefSets();
  for (const r of target.targetRepos)
    if (strVal(r) !== undefined && isResolvedRepo(repoKey(r)))
      for (const k of repoForms(r, target.aliases)) if (isResolvedRepo(k)) repos.add(k);
  const tRefs = target.targetRefs ?? [];
  const allRefs = [...tRefs, ...(target.linkedIssues ?? [])];
  if (targetBlocked(target, repos, allRefs)) return () => true;
  const targetNumeric = tRefs.length > 0 && allRefs.every((r) => isNumericItemRef(r));
  for (const r of allRefs) addRefKeys(r, local, forge, nums);
  for (const n of target.targetNums ?? []) addNums(String(n), nums);
  if (local.size === 0 && nums.size === 0) return () => true;
  for (const run of target.targetRunIds ?? []) for (const f of runForms(run)) runs.add(f);
  const tRefSets = { nums, forge, local, targetNumeric };
  return (row: TailRow): boolean => {
    const ev = row.event;
    if (typeof ev !== "string") return true;
    if (ALWAYS_IRRELEVANT_EVENTS.has(ev)) return false;
    if (
      !SCOPED_GOVERNANCE_EVENTS.has(ev) ||
      badRowShape(row) ||
      hasParentWitness(row) ||
      matchesRun(row, runs)
    )
      return true;
    const [repo, ref] = [strVal(row.repo), strVal(row.ref)];
    const id = isObj(row.ref_identity) ? row.ref_identity : undefined;
    if (skipOptionalRow(ev, row, ref, id)) return false;
    if (repo === undefined || (ref === undefined && !REF_OPTIONAL.has(ev))) return true;
    if (matchesRef(row, ref, id, tRefSets)) return true;
    if (!sameRepo(repo, strVal(id?.namespace), repos, target.aliases)) return false;
    return ev === "retro" || !targetNumeric || !isNumericItemRef(ref, id);
  };
}

export const isRelevantRow = (row: TailRow, target: RelevanceTarget): boolean =>
  createInvalidates(target)(row);
