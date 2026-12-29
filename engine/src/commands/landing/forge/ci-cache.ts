// The CI advisories land-check prints once per forge range (orch_landing_preflight
// `_new_forge_ci_advisories`, `_report_landing_forge_ci`): their fingerprints live in a cache beside
// the ledger, outside the gate and the receipt, read and written under the cache's lock.
import { createHash } from "node:crypto";

import { pyInt } from "../../review/report-text.ts";
import { reportForgeCi } from "./ci-report.ts";
import { ahead, type UnsavedCi } from "./ci-unsaved.ts";
import { PyOSError, PyValueError } from "./errors.ts";
import { pyDumps } from "./executable.ts";
import { heldOutput } from "./forge-text.ts";
import { isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, pyStr } from "./py-value.ts";
import type { Locks, StateFiles } from "./state-files.ts";

/** What the advisory cache reads and where its lines go. */
export interface CiPorts {
  readonly files: StateFiles;
  readonly locks: Locks;
  readonly env: Readonly<Record<string, string | undefined>>;
  /** `core._FULL` (`--full`): every advisory prints, seen or not. */
  readonly full: boolean;
  readonly out: (line: string) => void;
  /** Where the cache waits until the command has answered. Without it each report saves it. */
  readonly unsaved?: UnsavedCi | undefined;
}

const LIMIT = 500;

/** `AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT` as `int()` reads it; unreadable or below 1 is 500. */
function cacheLimit(env: CiPorts["env"]): number {
  const raw = env["AGENT_ORCHESTRATION_CI_ADVISORY_CACHE_LIMIT"];
  const limit = raw === undefined ? LIMIT : pyInt(raw);
  return limit === undefined || limit < 1 ? LIMIT : limit;
}

/** `core._read_json(path)`, an unreadable or undecodable cache read as empty. */
function readCache(files: StateFiles, path: string): PyJson {
  try {
    return files.readJson(path);
  } catch (error) {
    if (error instanceof PyOSError || error instanceof PyValueError) return [];
    throw error;
  }
}

/** `updated == cached`: the same texts in the same order. */
const unchanged = (updated: readonly string[], cached: PyJson): boolean =>
  isList(cached) &&
  cached.length === updated.length &&
  cached.every((entry, index) => entry === updated[index]);

/** `_new_forge_ci_advisories`: the messages not yet printed for this target and head (all under
 * `--full`), remembering the newest `limit` fingerprints; every message when the cache fails. */
export function newCiAdvisories(
  ports: CiPorts,
  ledger: string,
  state: PyObject,
  advisories: ReadonlyMap<string, string>,
): string[] {
  const { files, full } = ports;
  const path = `${files.realpath(ledger)}.ci-advisories.json`;
  const limit = cacheLimit(ports.env);
  const fingerprints = new Map<string, string>();
  for (const message of advisories.keys()) {
    const key = pyDumps([at(state, "target"), at(state, "head"), message]);
    fingerprints.set(createHash("sha256").update(key).digest("hex"), message);
  }
  try {
    return ports.locks.lock(`${path}.lock`, () => {
      const cached = readCache(files, path);
      const seen = new Set(
        isList(cached) ? cached.filter((entry) => typeof entry === "string") : [],
      );
      const fresh = [...fingerprints.keys()].filter((digest) => !seen.has(digest));
      const updated = [...seen, ...fresh].slice(-limit);
      if (!unchanged(updated, cached))
        files.atomicText(path, `${pyDumps(updated.map((s): PyJson => s))}\n`, true);
      return [...fingerprints]
        .filter(([digest]) => !seen.has(digest) || full)
        .map(([, message]) => message);
    });
  } catch (error) {
    if (error instanceof PyOSError) return [...advisories.keys()];
    throw error;
  }
}

/** `_report_landing_forge_ci(core, state, ledger)`: a draft's skipped checks, then each new
 * advisory with its fix. The lines wait for the cache, which can defer (#1646 F1). */
export const reportLandingForgeCi = (ports: CiPorts, ledger: string, state: PyObject): void =>
  heldOutput(ports.out, (out) => report({ ...ports, out }, ledger, state));

function report(ports: CiPorts, ledger: string, state: PyObject): void {
  const { advisories } = reportForgeCi(state, { draftSkipsOnly: true }, ports.out);
  if (advisories.size === 0) return;
  const { unsaved } = ports;
  const seen = unsaved === undefined ? ports : { ...ports, ...ahead(ports, unsaved) };
  for (const message of newCiAdvisories(seen, ledger, state, advisories))
    ports.out(
      `advisory: CI at ${pyStr(at(state, "head"))}: ${message}; ${advisories.get(message) ?? ""}`,
    );
  unsaved?.saves.push(() => void newCiAdvisories(ports, ledger, state, advisories));
}
