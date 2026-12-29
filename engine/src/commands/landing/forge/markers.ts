// Q21: the markers, target locks and attempts land-check keeps beside the ledger and the receipt,
// under the names `orch_landing_base` and `orch_landing_queue_receipt` give them.
import { createHash } from "node:crypto";

import { pythonRegex } from "../../../parity/regex.ts";
import { Defer } from "../../review/report-text.ts";
import type { LandArgs } from "../command.ts";
import { PyOSError, PyUnicodeError, PyValueError } from "./errors.ts";
import { pyDumps, pyDumpsCompact } from "./executable.ts";
import { isDict, isList } from "./py-json.ts";
import type { PyJson, PyObject } from "./py-json.ts";
import { at, pyEq, pyStr, pyTruthy } from "./py-value.ts";
import type { Out } from "./queue-text.ts";
import {
  lockFilePath,
  PyFileNotFoundError,
  pyJoin,
  pySplit,
  sharedExpandUser,
} from "./state-files.ts";
import type { StateFiles } from "./state-files.ts";

type Env = Readonly<Record<string, string | undefined>>;

/** Where a command runs: its environment (`HOME`, the assets override) and current directory. */
export interface PathContext {
  readonly env: Env;
  readonly cwd: string;
}

const codePoints = (text: string): number[] => Array.from(text, (char) => char.codePointAt(0) ?? 0);

/** Python's `str` order: code points, so an astral character sorts after U+FFFF. */
function byCodePoints(left: string, right: string): number {
  const [a, b] = [codePoints(left), codePoints(right)];
  for (let index = 0; index < Math.min(a.length, b.length); index++)
    if (a[index] !== b[index]) return (a[index] ?? 0) - (b[index] ?? 0);
  return a.length - b.length;
}

function sortKeys(value: PyJson): PyJson {
  if (isList(value)) return value.map(sortKeys);
  if (!isDict(value)) return value;
  const keys = [...value.keys()].sort(byCodePoints);
  return new Map(keys.map((key) => [key, sortKeys(value.get(key) ?? null)]));
}

/** `json.dumps(value, sort_keys=True)`. */
export const sortedDumps = (value: PyJson): string => pyDumps(sortKeys(value));

/** SHA-256 of `json.dumps(value, sort_keys=True, separators=(",", ":"))`. */
export const sortedCompactDigest = (value: PyJson): string =>
  sha256(pyDumpsCompact(sortKeys(value)));

const lone = (code = 0) => code >= 0xd800 && code <= 0xdfff;

/** `text.encode("utf-8")` hashed; Python's `UnicodeEncodeError` names the first run of lone
 * surrogates. */
function sha256(text: string): string {
  const points = codePoints(text);
  const start = points.findIndex((code) => lone(code));
  if (start < 0) return createHash("sha256").update(text, "utf8").digest("hex");
  let end = start + 1;
  while (lone(points[end])) end += 1;
  const what =
    end === start + 1
      ? `character '\\u${(points[start] ?? 0).toString(16)}' in position ${start}`
      : `characters in position ${start}-${end - 1}`;
  throw new PyUnicodeError(`'utf-8' codec can't encode ${what}: surrogates not allowed`);
}

/** The directory of `ledger`'s real path, created as `os.makedirs(..., exist_ok=True)` does. */
function ledgerDirectory(files: StateFiles, ledger: string): string {
  const directory = pySplit(files.realpath(ledger))[0];
  files.makedirs(directory);
  return directory;
}

/** `target_lock_path`: `land.<sha256(target)>.lock.sqlite` beside the ledger. */
export const targetLockPath = (files: StateFiles, ledger: string, target: PyJson): string =>
  lockFilePath(ledgerDirectory(files, ledger), `land.${sha256(pyStr(target))}.lock.sqlite`);

/** `queue_lock_path`: `land-queue.<sha256(attempt)>.lock.sqlite` beside the receipt. Python hashes
 * `os.fsencode(attempt)`, which matches UTF-8 for every path the port can spell. */
export const queueLockPath = (attempt: string): string =>
  lockFilePath(
    pySplit(attempt)[0],
    `land-queue.${createHash("sha256").update(attempt, "utf8").digest("hex")}.lock.sqlite`,
  );

/** `attempt_marker_path`: `land-attempt.<sha256(json.dumps([adapter, target, base_ref, head,
 * operation]))>.json` beside the ledger. */
export const attemptMarkerPath = (files: StateFiles, ledger: string, key: PyJson[]): string =>
  pyJoin(ledgerDirectory(files, ledger), `land-attempt.${sha256(pyDumps(key))}.json`);

/** `os.path.expanduser` with `HOME`; `~user` or no `HOME` needs the password database. */
export function expandUser(path: string, env: Env): string {
  const expanded = sharedExpandUser(path, env["HOME"]);
  if (expanded === undefined) throw new Defer("expanduser needs the password database");
  return expanded;
}

/** `--ledger`, else `ledger.jsonl` beside `--assets` or the default assets file. */
export function defaultLedger(files: StateFiles, a: LandArgs, { env }: PathContext): string {
  const text = (name: string) => (typeof a[name] === "string" ? a[name] : "");
  if (text("ledger") !== "") return text("ledger");
  const override = env["AGENT_ORCHESTRATION_ASSETS"] ?? "";
  const fallback = () =>
    override !== "" ? override : expandUser("~/.config/agent-orchestration/assets.yaml", env);
  const assets = text("assets") !== "" ? text("assets") : fallback();
  return pyJoin(pySplit(files.abspath(assets))[0], "ledger.jsonl");
}

/** `_github_marker_path`: the queue marker of `current`'s range beside the ledger. */
export function githubMarkerPath(
  files: StateFiles,
  a: LandArgs,
  current: PyObject,
  context: PathContext,
): string {
  const ledger = defaultLedger(files, a, context);
  const range = ["target", "base_ref", "head"].map((key) => at(current, key));
  const adapter = typeof a["adapter"] === "string" ? a["adapter"] : null;
  return attemptMarkerPath(files, ledger, [adapter, ...range, "queue"]);
}

/** `read_attempt_marker`: the marker's dict, or null when it is unreadable or not a dict (a JSON
 * nesting Python would refuse with `RecursionError` defers). */
export function readAttemptMarker(files: StateFiles, path: string): PyObject | null {
  let data: PyJson;
  try {
    data = files.readJson(path);
  } catch (error) {
    if (error instanceof PyOSError || error instanceof PyValueError) return null;
    throw error;
  }
  return isDict(data) ? data : null;
}

/** `write_attempt_marker`: sorted JSON and a newline, private, replaced atomically. */
export const writeAttemptMarker = (files: StateFiles, path: string, payload: PyObject): void =>
  files.atomicText(path, sortedDumps(payload) + "\n");

/** `clear_attempt_marker`: a missing marker is already clear. */
export function clearAttemptMarker(files: StateFiles, path: string): void {
  try {
    files.unlink(path);
  } catch (error) {
    if (!(error instanceof PyFileNotFoundError)) throw error;
  }
}

const sameRange = (marker: PyObject, saved: PyObject, key: string): boolean =>
  pyEq(marker.get(key), at(saved, key));

/** `_valid_github_marker`: a pending or admitted queue marker of the saved receipt's range. */
export function validGithubMarker(marker: PyJson | null, saved: PyObject): boolean {
  if (!isDict(marker)) return false;
  const state = marker.get("state");
  return (
    (state === "pending" || state === "admitted") &&
    sameRange(marker, saved, "target") &&
    sameRange(marker, saved, "base_ref") &&
    sameRange(marker, saved, "head") &&
    marker.get("operation") === "queue"
  );
}

/** `_attempt_path`: `<realpath(receipt)>.queue-<sha256(json.dumps([target, base_ref, head]))>`. */
export function attemptPath(
  files: StateFiles,
  receipt: string,
  current: PyObject,
  env: Env,
): string {
  const real = files.realpath(expandUser(receipt, env));
  const range = ["target", "base_ref", "head"].map((key) => at(current, key));
  return `${real}.queue-${sha256(pyDumps(range))}`;
}

/** `core._read_json(receipt)`, whose error the action line prints: Python words a receipt that is not
 * UTF-8 or not JSON in the words of its version (3.13 names a trailing comma), so those defer. */
export function readReceipt(files: StateFiles, path: string): PyJson {
  try {
    return files.readJson(path);
  } catch (error) {
    if (error instanceof PyValueError)
      throw new Defer("Python's version words a receipt it cannot decode");
    throw error;
  }
}

/** `save_queued_receipt`: the decision as `queued`; a write failure is false, and a queue (not a
 * merge) also prints the advisory. */
export function saveQueuedReceipt(
  files: StateFiles,
  out: Out,
  receipt: string,
  decision: PyObject,
  enqueuedAt: PyJson | undefined,
  mergeCommit: PyJson | undefined,
  env: Env,
): boolean {
  const path = expandUser(receipt, env);
  const queued = new Map(decision).set("decision", "queued");
  if (pyTruthy(enqueuedAt)) queued.set("enqueued_at", enqueuedAt ?? null);
  if (pyTruthy(mergeCommit)) queued.set("merge_commit", mergeCommit ?? null);
  try {
    files.atomicText(path, sortedDumps(queued) + "\n");
  } catch (error) {
    if (!(error instanceof PyOSError)) throw error;
    if (!pyTruthy(mergeCommit))
      out(
        "advisory: queued but receipt update failed; run the status command above before retrying",
      );
    return false;
  }
  return true;
}

// `str.isspace()` code points, so `strip()` leaves nothing exactly when Python's would.
const SPACE = new Set(
  codePoints(
    "\t\n\v\f\r\x1c\x1d\x1e\x1f \x85\xa0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000",
  ),
);
/** `not text.strip()`. */
export const pyBlank = (text: string): boolean => codePoints(text).every((code) => SPACE.has(code));

/** `core.COMMIT_SHA`: a full SHA-1 or SHA-256 object name. */
export const COMMIT_SHA = pythonRegex(String.raw`^[0-9a-f]{40}(?:[0-9a-f]{24})?\Z`);

/** `_reported_queue_status`: the adapter's status for this range, when complete. */
export function reportedQueueStatus(current: PyObject, result: PyJson): string | null {
  if (!isDict(result)) return null;
  for (const key of ["head", "base_ref"]) {
    const expected = at(current, key);
    if (!pyEq(result.has(key) ? result.get(key) : expected, expected)) return null;
  }
  const status = result.get("status");
  // Only a str equals a str in Python, so the status checks are plain comparisons.
  if (status === "pending" || status === "not admitted") return status;
  const reason = result.get("reason");
  if (status === "removed" && typeof reason === "string") return pyBlank(reason) ? null : "removed";
  const sha = result.get("sha");
  return status === "merged" && typeof sha === "string" && COMMIT_SHA.test(sha) ? "merged" : null;
}
