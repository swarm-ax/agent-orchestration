// A command-local governance view. Only journal verification runs under reviews.lock.
import { preference } from "../../core/assets.ts";
import { strip } from "../../core/yaml.ts";
import { streamLedgerLines } from "../ledger/reader.ts";
import * as guard from "../review/entry-e1.ts";
import * as rev from "../review/entry.ts";
import { Defer, defer, wrapDefer } from "../review/node-round-helpers.ts";
import { reviewOnlyForgeRef } from "./complex-ref.ts";
import { aliasRepo, INPUTS_CHANGED, type LandingPolicy } from "./entry.ts";
import { foreignRows } from "./foreign-row.ts";
import * as f from "./forge/entry.ts";

export { ledgerRefKey, entryRole } from "../review/ledger-fields.ts";
type Entry = readonly [number, f.PyObject];
type Env = Readonly<Record<string, string | undefined>>;
type Ns = Record<string, unknown>;
type Batch = { entries: Entry[]; pending: guard.GovernanceArchiveBatch["pending"] };
type View = Batch & { journal: guard.ReadJournal; invalidates: guard.TailInvalidates };

// Only canonical JSON round-trips byte for byte. Duplicate keys (even escaped
// ones) disappear on re-encoding, so they still reach the strict Python codec.
function safeLive(value: unknown, depth: number): boolean {
  if (typeof value === "number")
    return Number.isFinite(value) && Math.abs(value) <= Number.MAX_SAFE_INTEGER;
  if (value === null || typeof value !== "object") return true;
  if (depth >= 64) return false;
  return Object.values(value).every((child) => safeLive(child, depth + 1));
}

function liveRow(text: string): f.PyJson | undefined {
  if (text.startsWith("{") && !text.includes("\\u0000")) {
    try {
      const parsed = JSON.parse(text) as Ns;
      if (safeLive(parsed, 0) && JSON.stringify(parsed) === text) {
        const event = parsed["event"];
        if (typeof event === "string" && guard.ALWAYS_IRRELEVANT_EVENTS.has(event))
          return undefined;
        return projectedValue(parsed, true);
      }
    } catch {
      // The original reader owns malformed rows and all numeric/depth deferrals.
    }
  }
  return f.pyJsonLoads(text, true);
}

function ledgerObject(value: f.PyJson): f.PyObject {
  if (!f.isDict(value)) throw new rev.MalformedRowError("malformed ledger row");
  return value;
}

function scanLive(scan: guard.LedgerScan, entries: Entry[], seen: { pos: number }): void {
  for (const text of streamLedgerLines(scan.readActiveChunks())) {
    const pos = seen.pos++;
    if (strip(text) === "") continue;
    const value = liveRow(text);
    if (value === undefined) continue;
    const row = ledgerObject(value);
    const event = row.get("event");
    if (typeof event !== "string" || !guard.ALWAYS_IRRELEVANT_EVENTS.has(event))
      entries.push([pos, row]);
  }
}

// The archive codec marks Python floats, including integral ones, with a reserved key.
// Live decimals round-trip only when non-integral. A spelling like 1.0 or 1e0
// changes on re-encoding and therefore goes through pyJsonLoads instead.
function projectedValue(value: unknown, live = false): f.PyJson {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (live && typeof value === "number") return new f.PyFloat(value);
  if (Array.isArray(value)) return value.map((item) => projectedValue(item, live));
  if (typeof value !== "object") return defer("unsupported archive number");
  const obj = value as Ns;
  const marked = obj["\0float"];
  if (typeof marked === "number" && Object.keys(obj).length === 1) return new f.PyFloat(marked);
  return new Map(Object.entries(obj).map(([k, v]) => [k, projectedValue(v, live)]));
}

function readGovernanceLedger(scan: guard.LedgerScan, env: Env): Batch {
  const batch = guard.loadGovernanceArchives(scan.archives, env, { stopOnInvalid: true });
  if (batch.firstMalformed !== null) throw new rev.MalformedRowError("malformed ledger row");
  const entries: Entry[] = batch.entries.map(([pos, row]) => [
    pos,
    ledgerObject(projectedValue(row)),
  ]);
  const seen = { pos: batch.lineCount };
  scanLive(scan, entries, seen);
  return { entries, pending: batch.pending };
}

type CheckRow = (row: guard.TailRow, tail?: boolean) => void;
type Scope = {
  a: Ns;
  p: LandingPolicy;
  issues: readonly string[];
  check: CheckRow;
  checkRanges?: (rounds: guard.TailRow[], entries: Entry[]) => void;
  checkNames: (entries: Entry[]) => void;
};
/** A round or decision that spends the same cap, even under a label no other gate relates to it. */
function sharesCap(p: LandingPolicy, row: guard.TailRow): boolean {
  if (row.event !== "review-round" && row.event !== "review-cap") return false;
  const key = rev.capRefKey(row.ref);
  return key !== undefined && key === rev.capRefKey(p.ref);
}
function ownRound(p: LandingPolicy, row: guard.TailRow) {
  if (row.event !== "review-round" || (row.ref !== p.ref && row.ref !== p.legacyItem?.ref))
    return false;
  const repo = aliasRepo(row.repo, p.aliases);
  return repo !== null && p.names.has(repo);
}
/** `inScope` for one row; most rows share their ref and repository, so keep those answers. */
function scopeMemo(inScope: guard.TailInvalidates): (r: f.PyObject) => boolean {
  const seen = new Map<string, boolean>();
  return (r) => {
    const [ref, repo, linked] = [r.get("ref"), r.get("repo"), r.get("linked_issues")];
    const row = { event: "review-round", ref, repo, linked_issues: linked };
    if (typeof ref !== "string" || typeof repo !== "string" || linked !== undefined)
      return inScope(row);
    const key = JSON.stringify([ref, repo]);
    let answer = seen.get(key);
    if (answer === undefined) seen.set(key, (answer = inScope(row)));
    return answer;
  };
}
function predicate(scope: Scope, entries: Entry[]): guard.TailInvalidates {
  const { a, p, issues, check } = scope;
  const linked = a["_linked_issues"];
  const raw = reviewOnlyForgeRef(a, p.ref);
  const target = {
    targetRepos: [...p.names, ...p.trustedNames, p.repo ?? "", p.legacyItem?.repo ?? ""],
    aliases: p.aliases,
    targetRefs: p.legacyItem ? [p.ref, p.legacyItem.ref] : [p.ref],
    linkedIssues: [...issues, ...(Array.isArray(linked) ? linked.map(String) : [])],
    repoTransfers: preference(p.approvalAssets, "review.repo_transfers"),
    legacyItemRefs: preference(p.approvalAssets, "review.legacy_item_refs"),
  };
  const inScope = scopeMemo(guard.createInvalidates(target));
  const foreign = foreignRows(a, p, issues);
  const runs = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string") runs.add(v);
  };
  add(a["run_id"]);
  add(p.attestation["run_id"]);
  const rounds = new Map<string, guard.TailRow>();
  const matched: (readonly [number, guard.TailRow])[] = [];
  for (const [position, r] of entries) {
    if (foreign(r)) rev.checkReviewRow(r);
    else {
      const row = rev.reviewRow(r, { allowFloat: true });
      check(row);
      // Keep row matching aligned with the policy label when the checkout cannot verify it.
      const own = raw !== undefined && row.ref === raw ? { ...row, ref: p.ref } : row;
      if (ownRound(p, own)) matched.push([position, own]);
    }
    if (!inScope(r)) continue;
    for (const k of ["run_id", "worker_run", "selection", "review_run"]) add(r.get(k));
  }
  for (const [pos, row] of rev.historical(matched, { evidence: rev.roundEvidence }))
    rounds.set(JSON.stringify([row.ref, rev.runKey(row.run_id) ?? pos]), row);
  scope.checkRanges?.([...rounds.values()], entries);
  const invalidates = guard.createInvalidates({ ...target, targetRunIds: [...runs] });
  return (row) => {
    if (
      invalidates(row) ||
      sharesCap(p, row) ||
      (typeof a["plan_ref"] === "string" && !guard.ALWAYS_IRRELEVANT_EVENTS.has(String(row.event)))
    )
      return true;
    // A structurally disjoint ref can still require Python in the Node preflight.
    if (!guard.ALWAYS_IRRELEVANT_EVENTS.has(String(row.event))) {
      const value = projectedValue(row);
      if (!f.isDict(value)) return true;
      // A row needing Git or deeper validation is checked after releasing the lock.
      try {
        check(rev.reviewRow(value, { allowFloat: true }), true);
      } catch (error) {
        if (error instanceof Defer) return true;
        throw error;
      }
    }
    return false;
  };
}

type Snapshot = {
  readonly path: string;
  persist: () => void;
  invalidate: () => void;
  ensureLoaded: () => void;
  configure: (scope: Scope) => void;
  refreshIfChanged: () => boolean;
  precheckChanges: () => void;
  advanceIfUnaffected: (current: unknown) => boolean;
  setOwnChain: (match: ((row: guard.TailRow) => boolean) | undefined) => void;
  reloadUnlocked: () => number;
  revision: () => number;
  entries: () => Entry[] | undefined;
};
export function governanceSnapshot(path: string, env: Env): Snapshot {
  let view: View | undefined;
  let scope: Scope | undefined;
  let ownChain: ((row: guard.TailRow) => boolean) | undefined;
  const invalidate = () => {
    view = undefined;
    ownChain = undefined;
  };
  // recheckLedger skips verification for equal tokens. Even identical stamps can hide a rewrite.
  let sequence = 0;
  const revision = () => ++sequence;
  const reloadUnlocked = () => {
    invalidate();
    const scanOnce = () => {
      const journal = guard.createReadJournal();
      return { ...journal.scanLedger(path, (scan) => readGovernanceLedger(scan, env)), journal };
    };
    let batch: Omit<View, "invalidates">;
    try {
      batch = wrapDefer(() => guard.rereadOnce(scanOnce));
    } catch (e) {
      if (
        e instanceof rev.MalformedRowError ||
        e instanceof f.JsonDecodeError ||
        e instanceof f.DupKeyError
      )
        return defer("malformed ledger row");
      if (e instanceof Error && ("code" in e || e.constructor === Error || e instanceof RangeError))
        return defer("unreadable governance ledger");
      throw e;
    }
    const { entries } = batch;
    if (scope) scope.checkNames(entries);
    view = {
      ...batch,
      invalidates: scope ? predicate(scope, entries) : () => true,
    };
    return revision();
  };
  const ensureLoaded = () => {
    if (!view) reloadUnlocked();
  };
  const configure = (target: Scope) => {
    scope = target;
    if (view) view.invalidates = predicate(target, view.entries);
    else reloadUnlocked();
  };
  const advanceIfUnaffected = () => {
    if (view === undefined) return false;
    let [used, { invalidates }] = [false, view];
    const match = ownChain;
    const check = match
      ? (row: Readonly<Record<string, unknown>>) =>
          !used && match(row) ? ((used = true), false) : invalidates(row)
      : invalidates;
    return view.journal.verify({ invalidates: check });
  };
  const refreshIfChanged = () => view !== undefined && !advanceIfUnaffected();
  return {
    path,
    // Run pre-lock checks without advancing the approved revision. The locked
    // comparison must still force a new decision on any relevant ledger change.
    precheckChanges: () => {
      if (!refreshIfChanged()) return;
      const approved = view;
      try {
        reloadUnlocked();
      } finally {
        view = approved;
      }
    },
    persist: () => {
      if (view && scope && scope.a["plan"] !== true)
        guard.persistGovernanceSummaries(view.pending, env);
    },
    invalidate,
    ensureLoaded,
    configure,
    refreshIfChanged,
    advanceIfUnaffected,
    setOwnChain: (match) => void (ownChain = match),
    reloadUnlocked,
    revision,
    entries: () => view?.entries,
  };
}

/** Defer before any live forge read when the ledger holds an `identity-correction` row. */
export function deferIdentityCorrection(snap: Snapshot, path: string, env: Env): void {
  const active = snap.path === "" ? governanceSnapshot(path, env) : snap;
  active.ensureLoaded();
  if (active.entries()?.some(([, row]) => row.get("event") === "identity-correction") === true)
    defer("identity-correction");
}

export function watchInputs(
  root: string,
  inputs: string[],
  env: Env,
  forgeTarget = false,
  sameAssets?: (final?: boolean) => boolean,
): (final?: boolean) => void {
  const policy = guard.createReadJournal();
  const finalPolicy = guard.createReadJournal();
  if (sameAssets !== undefined) {
    policy.addCheck(sameAssets);
    finalPolicy.addCheck(() => sameAssets(true));
  }
  for (const path of [
    ...inputs,
    f.pyJoin(root, "AGENTS.md"),
    f.pyJoin(root, ".agents/orchestration.md"),
  ]) {
    const before = wrapDefer(() => policy.readFile(path));
    // After Git only the content counts: a touch or an identical rewrite changes no decision.
    finalPolicy.addCheck(() => {
      const now = guard.probeFile(path);
      if (before.kind === "file") return now.kind === "file" && now.hash === before.hash;
      if (before.kind === "dangling") return now.kind === "dangling" && now.link === before.link;
      return now.kind === "absent";
    });
  }
  const checkout = guard.createReadJournal();
  try {
    // Local landings resolve mutable branch and remote refs during preflight.
    const semantic = { semanticConfig: true };
    if (forgeTarget) guard.watchPlainGit(checkout, root, env, { ...semantic, mode: "identity" });
    else guard.watchPlainGit(checkout, root, env, semantic);
  } catch {
    // Earlier argument and policy errors still take precedence over the lock check.
    return () => defer("unsupported Git checkout");
  }
  // The checkout veto belongs before effect validation. Recheck policy, assets and
  // forge-state after Git without vetoing a concurrent same-tip backend migration.
  return (final = false) => {
    if (final ? finalPolicy.verify() : policy.verify() && checkout.verify()) return;
    if (final)
      throw new f.PyValueError("landing inputs changed before writing the landing receipt");
    defer(INPUTS_CHANGED);
  };
}
