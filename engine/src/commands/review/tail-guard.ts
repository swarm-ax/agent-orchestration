// Fail-closed ledger tail verification and relevance predicates (E1, Part of #617).
// Implements design §2.1 (`unaffectedTail`) and §2.2 (`isRelevantRow` / `createInvalidates`).
import { Buffer, isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import { basename, dirname, join } from "node:path";

import { strip as pyStrip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { cleanRef } from "../../projection/clean-ref.ts";
import { parseForgeItem, policyForgeRepo, policyKey } from "../landing/forge-item.ts";
import { aliasRepo, repoKey, type Aliases } from "../landing/identity.ts";
import { decodedRun, runKey } from "../shared/run-id.ts";

export const DEFAULT_TAIL_MAX_BYTES = 262_144;
const MAX_JSON_DEPTH = 200;
const ARCHIVE_SUFFIX = pythonRegex(String.raw`^\.archive-[0-9]{16}\Z`);
const HASH_NUM = pythonRegex(String.raw`#([1-9][0-9]*)`, "g");
const ITEM_NUM = pythonRegex(
  String.raw`(?:^|[-/])(?:(?:pull|pulls|issues|merge_requests)[-/]|^(?:pr[-_ #]*|issue[-_ #]*|mr[-_ #]*|item[-_ #]*)?0*)([1-9][0-9]*)(?:[/?#]|\Z)`,
  "i",
);
const DIGITS = pythonRegex(String.raw`^[0-9]+\Z`);
const { O_NOFOLLOW, O_NONBLOCK, O_RDONLY } = fs.constants;

export const ALWAYS_IRRELEVANT_EVENTS: ReadonlySet<string> = new Set(
  "usage quota-sample runtime-evidence gate complete failure stalled-tick report filing retro-upstream capacity capacity-success".split(
    " ",
  ),
);
export const SCOPED_GOVERNANCE_EVENTS: ReadonlySet<string> = new Set(
  "review-round review-cap implementation self-review merge-review-chain select select-receipt select-floor dispatch-check dispatch dispatch-hold dispatch-exempt escalate retro".split(
    " ",
  ),
);
const REF_OPTIONAL: ReadonlySet<string> = new Set(["select", "select-receipt", "retro"]);
const RUN_ID_FIELDS = ["run_id", "worker_run", "selection", "selection_run_id"] as const;

type StatVal = bigint | number;
export type SegmentStamp = readonly [StatVal, StatVal, StatVal, StatVal, StatVal];
export type LedgerSegmentRev = readonly [name: string, stamp: SegmentStamp | null];
export type LedgerRevision = readonly LedgerSegmentRev[];
export type TailRow = Readonly<Record<string, unknown>>;
export type TailInvalidates = (row: TailRow) => boolean;
export type UnaffectedTailOptions = { readonly maxBytes?: number };
export type RelevanceTarget = {
  readonly targetRepos: readonly string[];
  readonly aliases?: Aliases;
  readonly targetRefs?: readonly string[];
  readonly linkedIssues?: readonly string[];
  readonly targetNums?: readonly (string | number)[];
  readonly targetRunIds?: readonly string[];
};
type NormStamp = readonly [bigint, bigint, bigint, bigint, bigint];
type TailPlan = { offset: number; delta: number; dev: bigint; ino: bigint };

const isObj = (v: unknown): v is TailRow =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const strVal = (v: unknown): string | undefined =>
  typeof v === "string" && pyStrip(v) !== "" ? v : undefined;

function normStamp(s: SegmentStamp | null): NormStamp | null {
  if (s === null) return null;
  const out = s.map((v) => (typeof v === "bigint" ? v : Number.isSafeInteger(v) ? BigInt(v) : -1n));
  return out.every((n) => n >= 0n) ? (out as unknown as NormStamp) : null;
}

const sameStamp = (l: SegmentStamp | null, r: SegmentStamp | null): boolean => {
  if (l === null && r === null) return true;
  const [a, b] = [normStamp(l), normStamp(r)];
  return a !== null && b !== null && a.every((x, i) => x === b[i]);
};

export function segmentStamp(path: string): SegmentStamp | null {
  const st = fs.statSync(path, { bigint: true, throwIfNoEntry: false });
  return st === undefined ? null : [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs];
}

export function captureLedgerRevision(activePath: string): LedgerRevision {
  const [dir, base] = [dirname(activePath), basename(activePath)];
  let names: string[] = [];
  try {
    names = fs
      .readdirSync(dir)
      .filter((n) => n.startsWith(`${base}.`) && ARCHIVE_SUFFIX.test(n.slice(base.length)))
      .sort();
  } catch {
    // Missing or unreadable ledger dir fails closed on the active segment stamp.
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

function hasDuplicateOrDeepJson(raw: string, maxDepth: number): boolean {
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
      if (stack.length + 1 >= maxDepth) return true;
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

function parseDeltaRows(chunk: Buffer): TailRow[] | null {
  if (chunk[chunk.length - 1] !== 0x0a || chunk.includes(0x0d) || !isUtf8(chunk)) return null;
  const rows: TailRow[] = [];
  for (const line of chunk.toString("utf8").slice(0, -1).split("\n")) {
    if (pyStrip(line) === "") continue;
    const val: unknown = JSON.parse(line);
    if (!isObj(val) || hasDuplicateOrDeepJson(line, MAX_JSON_DEPTH)) return null;
    rows.push(val);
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
    return rows !== null && !rows.some((row) => invalidates(row));
  } catch {
    return false;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function addNums(raw: string, out: Set<string>): void {
  const s = pyStrip(raw);
  if (s === "") return;
  for (const m of s.matchAll(HASH_NUM)) if (m[1] !== undefined) out.add(m[1]);
  const m = ITEM_NUM.exec(s);
  if (m?.[1] !== undefined) out.add(m[1]);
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
  const raw = id.item_id;
  const item =
    typeof raw === "number" && Number.isSafeInteger(raw) && raw > 0 ? String(raw) : strVal(raw);
  if (item !== undefined && DIGITS.test(item) && BigInt(item) > 0n)
    nums.add(BigInt(item).toString());
  const repo =
    strVal(id.authority) !== undefined && strVal(id.path) !== undefined
      ? `${String(id.authority)}/${String(id.path)}`
      : strVal(id.repo);
  if (item !== undefined && repo !== undefined)
    forge.add(`${policyForgeRepo(repo, "443")}#${item}`);
  for (const k of ["local_id", "claim", "ref"] as const)
    addRefKeys(strVal(id[k]) ?? "", local, forge, nums);
}

const hitRepo = (raw: string, repos: ReadonlySet<string>, aliases?: Aliases): boolean => {
  if (repos.has(raw) || repos.has(repoKey(raw))) return true;
  const al = aliases === undefined ? null : aliasRepo(raw, aliases);
  return al !== null && (repos.has(al) || repos.has(repoKey(al)));
};
const hitSet = (a: ReadonlySet<string>, b: ReadonlySet<string>): boolean =>
  [...a].some((x) => b.has(x));
const runForms = (raw: string): string[] => {
  const s = pyStrip(raw);
  const k = s === "" ? undefined : runKey(s);
  return s === "" ? [] : k === undefined ? [s] : [s, k, decodedRun(k)];
};
const matchesRun = (row: TailRow, runs: ReadonlySet<string>): boolean =>
  runs.size > 0 &&
  RUN_ID_FIELDS.some((f) => {
    const raw = strVal(row[f]);
    return raw !== undefined && runForms(raw).some((x) => runs.has(x));
  });
const mkRefSets = (): [Set<string>, Set<string>, Set<string>] => [
  new Set<string>(),
  new Set<string>(),
  new Set<string>(),
];

function extractRowRefs(row: TailRow, ref: string | undefined, id: TailRow | undefined) {
  const [rN, rL, rF] = mkRefSets();
  if (ref !== undefined) addRefKeys(ref, rL, rF, rN);
  if (id !== undefined) addIdRefs(id, rL, rF, rN);
  if (Array.isArray(row.linked_issues))
    for (const it of row.linked_issues) if (typeof it === "string") addRefKeys(it, rL, rF, rN);
  return { rN, rL, rF };
}

/** Builds a 100% fail-closed `invalidates(row)` predicate for design §2.2. */
export function createInvalidates(target: RelevanceTarget): TailInvalidates {
  const [repos, runs] = [new Set<string>(), new Set<string>()];
  const [local, forge, nums] = mkRefSets();
  for (const r of target.targetRepos) {
    repos.add(r).add(repoKey(r));
    const al = target.aliases === undefined ? null : aliasRepo(r, target.aliases);
    if (al !== null) repos.add(al).add(repoKey(al));
  }
  for (const r of [...(target.targetRefs ?? []), ...(target.linkedIssues ?? [])])
    addRefKeys(r, local, forge, nums);
  for (const n of target.targetNums ?? []) addNums(String(n), nums);
  for (const run of target.targetRunIds ?? []) for (const f of runForms(run)) runs.add(f);
  return (row: TailRow): boolean => {
    const ev = row.event;
    if (typeof ev !== "string") return true;
    if (ALWAYS_IRRELEVANT_EVENTS.has(ev)) return false;
    if (!SCOPED_GOVERNANCE_EVENTS.has(ev)) return true;
    const [repo, ref] = [strVal(row.repo), strVal(row.ref)];
    const badId =
      row.ref_identity !== undefined && row.ref_identity !== null && !isObj(row.ref_identity);
    if (
      repo === undefined ||
      (ref === undefined && !REF_OPTIONAL.has(ev)) ||
      badId ||
      matchesRun(row, runs)
    )
      return true;
    const id = isObj(row.ref_identity) ? row.ref_identity : undefined;
    const { rN, rL, rF } = extractRowRefs(row, ref, id);
    if (hitSet(rN, nums) || hitSet(rF, forge)) return true;
    const ns = id === undefined ? undefined : strVal(id.namespace);
    const same =
      hitRepo(repo, repos, target.aliases) ||
      (ns !== undefined && hitRepo(ns, repos, target.aliases));
    return same && ((ev === "retro" && ref === undefined) || hitSet(rL, local));
  };
}

export const isRelevantRow = (row: TailRow, target: RelevanceTarget): boolean =>
  createInvalidates(target)(row);
