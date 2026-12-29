// What a reviewer `select` reads before it records a pick: the run ID and rubric of the call
// (`selection_inputs`) and whether the pick would resolve a pending gate.
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { dirname, join } from "node:path";

import {
  pyJsonLoads,
  PyFloat,
  type PyJson,
  type PyObject,
} from "../commands/landing/forge/py-json.ts";
import { gateLabel, gateRepoLabel, validEntry } from "../commands/ledger/gate-rows.ts";
import {
  DEFAULT_JOURNAL_MAX_FILE_BYTES,
  fastFileMatch,
  probeFile,
  type FileSnap,
  type ReadJournal,
} from "../commands/review/entry-e1.ts";
import { runKey, sameRun } from "../commands/review/resolutions.ts";
import { type RecordedCall, rubricOf } from "./record-rows.ts";
import type { SelectHost } from "./select-host.ts";
export type { SelectHost };
import { deferNow } from "./types.ts";

const SELECTION_EVENTS = ["select", "select-receipt", "dispatch-check"];

export const ledgerOf = (host: SelectHost): string => join(dirname(host.plansDir), "ledger.jsonl");

/** Whether a selection row already holds the run ID. */
function used(rows: SelectHost["rows"], run: string): boolean {
  return rows.some(
    (row) => SELECTION_EVENTS.includes(row["event"] as string) && sameRun(row["run_id"], run),
  );
}

/** `selection_inputs`: the run ID and rubric. Python words every refusal. */
export function runInputs(
  call: RecordedCall,
  host: SelectHost,
): { runId: string | undefined; rubric: PyObject | null } {
  try {
    const runId = call.runId === "auto" ? randomUUID().replaceAll("-", "") : call.runId;
    if (runId !== undefined && (runKey(runId) === undefined || used(host.rows, runId)))
      return deferNow("the run ID is refused");
    return { runId, rubric: call.rubric === undefined ? null : rubricOf(call.rubric) };
  } catch (error) {
    return deferNow(error instanceof Error ? error.message : "the run ID needs Python");
  }
}

export type GateWatchScope = {
  readonly gate: "select" | "dispatch-check";
  readonly repo: string;
  readonly ref: string;
};

const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function canonicalGateValue(v: PyJson | undefined): unknown {
  if (v instanceof PyFloat) return { "\0float": v.value };
  if (Array.isArray(v)) return v.map(canonicalGateValue);
  if (v instanceof Map)
    return Object.fromEntries(
      Array.from(v as PyObject)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, val]) => [k, canonicalGateValue(val)]),
    );
  return v;
}

function parseGateIndex(bytes: Buffer): PyObject | undefined {
  try {
    const loaded = pyJsonLoads(utf8.decode(bytes));
    if (!(loaded instanceof Map)) return undefined;
    for (const [k, v] of Array.from(loaded as PyObject)) if (!validEntry(k, v)) return undefined;
    return loaded as PyObject;
  } catch {
    return undefined;
  }
}

const sameLink = (a: Extract<FileSnap, { kind: "file" }>, b: Extract<FileSnap, { kind: "file" }>) =>
  (a.meta[1] !== undefined) === (b.meta[1] !== undefined) &&
  (a.meta[1] === undefined || (b.meta[1] === a.meta[1] && b.real === a.real));

function verifyGateFile(
  index: string,
  init: Extract<FileSnap, { kind: "file" }>,
  scope: GateWatchScope,
  key: string,
  initEntry: string | undefined,
): boolean {
  if (fastFileMatch(index, init)) return true;
  const cur = probeFile(index, DEFAULT_JOURNAL_MAX_FILE_BYTES);
  if (cur.kind === "absent") return initEntry === undefined;
  if (cur.kind !== "file" || !sameLink(init, cur)) return false;
  if (cur.hash === init.hash) return true;
  const parsed = parseGateIndex(cur.bytes);
  return (
    parsed !== undefined &&
    (scope.gate !== "select" || parsed.size > 0) &&
    JSON.stringify(canonicalGateValue(parsed.get(key))) === initEntry
  );
}

/** Semantic `.gates.json` watch: O(1) stat fast-path; on change inspects only THIS `(repo, ref)` entry. */
export function watchGatesSemantic(
  journal: ReadJournal,
  index: string,
  scope: GateWatchScope,
  captured?: FileSnap,
): FileSnap {
  const key = `${scope.gate}:${gateRepoLabel(scope.repo)}/${gateLabel(scope.ref)}`;
  const init = captured ?? probeFile(index, DEFAULT_JOURNAL_MAX_FILE_BYTES);
  const parsed = init.kind === "file" ? parseGateIndex(init.bytes) : undefined;
  const corrupt = init.kind === "file" && parsed === undefined;
  const initEntry =
    parsed === undefined ? undefined : JSON.stringify(canonicalGateValue(parsed.get(key)));
  journal.addCheck(() => {
    try {
      if (corrupt) return false;
      if (init.kind === "absent") {
        const cur = probeFile(index, DEFAULT_JOURNAL_MAX_FILE_BYTES);
        if (cur.kind === "absent") return true;
        if (scope.gate === "select" || cur.kind !== "file" || cur.meta[1] !== undefined)
          return false;
        const next = parseGateIndex(cur.bytes);
        return next !== undefined && !next.has(key);
      }
      return init.kind === "file" && verifyGateFile(index, init, scope, key, initEntry);
    } catch {
      return false;
    }
  });
  return init;
}

/** Python's `gate.passed()` after a pick removes an empty index or resolves this gate.
 * Returns the real gates index path when one exists, else `undefined`. */
export function requireNoPendingGate(
  journal: ReadJournal,
  ledger: string,
  ref: string,
  repo: () => string,
): string | undefined {
  const index = realpathSync.native(ledger) + ".gates.json";
  const initial = probeFile(index, DEFAULT_JOURNAL_MAX_FILE_BYTES);
  if (initial.kind === "dangling") deferNow("dangling gate index");
  if (initial.kind === "absent") {
    journal.readFile(index);
    return undefined;
  }
  const loaded = pyJsonLoads(utf8.decode(initial.bytes));
  if (!(loaded instanceof Map)) deferNow("the gate index needs Python");
  const entries = Array.from(loaded as PyObject);
  if (!entries.every(([k, v]) => validEntry(k, v)))
    deferNow("the gate index holds an invalid entry");
  if (entries.length === 0) deferNow("empty gate index would be removed");
  const repoName = repo();
  if (loaded.has(`select:${gateRepoLabel(repoName)}/${gateLabel(ref)}`))
    deferNow("a pending select gate would resolve");
  watchGatesSemantic(journal, index, { gate: "select", repo: repoName, ref }, initial);
  return index;
}
