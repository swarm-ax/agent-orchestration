// A command-local governance view. Only the bounded tail verifier runs under reviews.lock.
import { closeSync } from "node:fs";

import { preference } from "../../core/assets.ts";
import { strip } from "../../core/yaml.ts";
import { archivesOf, linesOf, located, openSegment } from "../ledger/reader.ts";
import * as guard from "../review/entry-e1.ts";
import { defer } from "../review/node-round-helpers.ts";
import { reviewRow } from "../review/row-types.ts";
import type { LandingPolicy } from "./entry.ts";
import * as f from "./forge/entry.ts";

export { ledgerRefKey, entryRole } from "../review/ledger-fields.ts";
type Entry = readonly [number, f.PyObject];
type Env = Readonly<Record<string, string | undefined>>;
type Ns = Record<string, unknown>;
type Rev = guard.LedgerRevision;
type Batch = { entries: Entry[]; pending: guard.GovernanceArchiveBatch["pending"] };
type View = Batch & { revision: Rev; invalidates: guard.TailInvalidates };
const fail = (_kind: string, reason: string): never => defer(reason);

function revision(path: string): Rev {
  const resolved = located(path, fail);
  const real = resolved ?? path;
  const rev = guard.captureLedgerRevision(real);
  if (rev.some(([, s]) => !guard.sameStamp(s, s))) defer("unreadable ledger revision");
  if (resolved !== undefined) {
    const listed = archivesOf(real, fail);
    if (
      !f.sameRevision(
        listed,
        rev.slice(0, -1).map(([name]) => name),
      )
    )
      defer("ledger rotated while reading");
  }
  return rev;
}

function scanLive(path: string, entries: Entry[], seen: { pos: number }): void {
  const active = openSegment(path, fail);
  if (!active) return;
  try {
    for (const { pos, text } of linesOf(active.fd, path, { fail }, seen)) {
      if (strip(text) === "") continue;
      const row = f.pyJsonLoads(text, true);
      if (!f.isDict(row)) return defer("malformed ledger row");
      const event = row.get("event");
      if (typeof event !== "string" || !guard.ALWAYS_IRRELEVANT_EVENTS.has(event))
        entries.push([pos, row]);
    }
  } catch (e) {
    if (e instanceof f.JsonDecodeError || e instanceof f.DupKeyError)
      return defer("malformed ledger row");
    throw e;
  } finally {
    closeSync(active.fd);
  }
}

// The archive codec marks Python floats, including integral ones, with a reserved key.
function archivedValue(value: unknown): f.PyJson {
  if (value === null || typeof value === "boolean" || typeof value === "string") return value;
  if (typeof value === "number" && Number.isSafeInteger(value)) return value;
  if (Array.isArray(value)) return value.map(archivedValue);
  if (typeof value !== "object") return defer("unsupported archive number");
  const obj = value as Ns;
  const marked = obj["\0float"];
  if (typeof marked === "number" && Object.keys(obj).length === 1) return new f.PyFloat(marked);
  return new Map(Object.entries(obj).map(([k, v]) => [k, archivedValue(v)]));
}

function readGovernanceLedger(rev: Rev, env: Env): Batch {
  const archives = rev.slice(0, -1).map(([name]) => name);
  const batch = guard.loadGovernanceArchives(archives, env, { stopOnInvalid: true });
  if (batch.firstMalformed !== null) return defer("malformed ledger row");
  const entries: Entry[] = batch.entries.map(([pos, row]) => {
    const value = archivedValue(row);
    if (!f.isDict(value)) return defer("malformed ledger row");
    return [pos, value];
  });
  const seen = { pos: batch.lineCount };
  scanLive(rev.at(-1)?.[0] ?? defer("missing ledger path"), entries, seen);
  return { entries, pending: batch.pending };
}

type CheckRow = (row: guard.TailRow) => void;
type Scope = {
  a: Ns;
  p: LandingPolicy;
  issues: readonly string[];
  check: CheckRow;
  checkNames: (entries: Entry[]) => void;
};
function predicate(scope: Scope, entries: Entry[]): guard.TailInvalidates {
  const { a, p, issues, check } = scope;
  const linked = a["_linked_issues"];
  const target = {
    targetRepos: [...p.names, ...p.trustedNames, p.repo ?? "", p.legacyItem?.repo ?? ""],
    aliases: p.aliases,
    targetRefs: p.legacyItem ? [p.ref, p.legacyItem.ref] : [p.ref],
    linkedIssues: [...issues, ...(Array.isArray(linked) ? linked.map(String) : [])],
    repoTransfers: preference(p.approvalAssets, "review.repo_transfers"),
    legacyItemRefs: preference(p.approvalAssets, "review.legacy_item_refs"),
  };
  const inScope = guard.createInvalidates(target);
  const runs = new Set<string>();
  const add = (v: unknown) => {
    if (typeof v === "string") runs.add(v);
  };
  add(a["run_id"]);
  add(p.attestation["run_id"]);
  for (const [, r] of entries) {
    check(reviewRow(r));
    if (
      !inScope({
        event: "review-round",
        ref: r.get("ref"),
        repo: r.get("repo"),
        linked_issues: r.get("linked_issues"),
      })
    )
      continue;
    for (const k of ["run_id", "worker_run", "selection", "review_run"]) add(r.get(k));
  }
  const invalidates = guard.createInvalidates({ ...target, targetRunIds: [...runs] });
  return (row) => {
    if (invalidates(row)) return true;
    // A structurally disjoint ref can still require Python in the Node preflight.
    if (!guard.ALWAYS_IRRELEVANT_EVENTS.has(String(row.event))) {
      const value = archivedValue(row);
      if (!f.isDict(value)) return true;
      check(reviewRow(value));
    }
    return false;
  };
}

type Snapshot = {
  persist: () => void;
  invalidate: () => void;
  ensureLoaded: () => void;
  configure: (scope: Scope) => void;
  refreshIfChanged: () => boolean;
  advanceIfUnaffected: (current: unknown) => boolean;
  reloadUnlocked: () => Rev;
  revision: () => Rev;
  entries: () => Entry[] | undefined;
};
export function governanceSnapshot(path: string, env: Env): Snapshot {
  let view: View | undefined;
  let scope: Scope | undefined;
  const invalidate = () => {
    view = undefined;
  };
  const reloadUnlocked = () => {
    invalidate();
    // A concurrent append must remain visible to the next lock-side comparison.
    const before = revision(path);
    let batch: Batch;
    try {
      batch = readGovernanceLedger(before, env);
    } catch (e) {
      if (e instanceof Error && ("code" in e || e.constructor === Error || e instanceof RangeError))
        return defer("unreadable governance ledger");
      throw e;
    }
    const { entries } = batch;
    if (scope) scope.checkNames(entries);
    view = {
      ...batch,
      revision: before,
      invalidates: scope ? predicate(scope, entries) : () => true,
    };
    return before;
  };
  const ensureLoaded = () => {
    if (!view) reloadUnlocked();
  };
  const configure = (target: Scope) => {
    scope = target;
    if (view) view.invalidates = predicate(target, view.entries);
    else reloadUnlocked();
  };
  const advanceIfUnaffected = (current: unknown) => {
    if (!view) return false;
    const real = view.revision.at(-1)?.[0];
    if (
      real === undefined ||
      !guard.unaffectedTail(view.revision, current as Rev, real, view.invalidates)
    )
      return false;
    view.revision = current as Rev;
    return true;
  };
  const refreshIfChanged = () => !!view && !f.sameRevision(revision(path), view.revision);
  return {
    persist: () => {
      if (view && scope) guard.persistGovernanceSummaries(view.pending, env);
    },
    invalidate,
    ensureLoaded,
    configure,
    refreshIfChanged,
    advanceIfUnaffected,
    reloadUnlocked,
    revision: () => revision(path),
    entries: () => view?.entries,
  };
}

export function watchInputs(root: string, inputs: string[], env: Env): () => void {
  const journal = guard.createReadJournal();
  for (const path of [
    ...inputs,
    f.pyJoin(root, "AGENTS.md"),
    f.pyJoin(root, ".agents/orchestration.md"),
  ])
    journal.readFile(path);
  try {
    // A disabled global config is safe only when Git's default files are also absent.
    if (env["GIT_CONFIG_GLOBAL"] === "/dev/null") {
      const home = env["HOME"] ?? defer("missing home");
      const xdg = env["XDG_CONFIG_HOME"] ?? f.pyJoin(home, ".config");
      for (const path of [f.pyJoin(home, ".gitconfig"), f.pyJoin(xdg, "git/config")])
        if (journal.readFile(path).kind !== "absent") defer("global Git configuration");
      const clean = { ...env };
      delete clean["GIT_CONFIG_GLOBAL"];
      guard.watchPlainGit(journal, root, clean);
    } else guard.watchPlainGit(journal, root, env);
  } catch {
    // Earlier argument and policy errors still take precedence over the lock check.
    return () => defer("unsupported Git checkout");
  }
  return () => {
    if (!journal.verify()) defer("landing inputs changed");
  };
}
