// What one keyed mutation does behind any receipt store, and the receipt text both engines share.
// Compiled by scriptc: a store that needs Node only (file-flock) lives in idempotency-store.ts.
import { isAbsolute } from "node:path";

import { PyValueError } from "./commands/landing/forge/errors.ts";
import { toJson } from "./commands/landing/forge/landing-adapter.ts";
import {
  get,
  isDict,
  isList,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "./commands/landing/forge/py-json.ts";
import { Defer } from "./commands/review/report-text.ts";
import { record } from "./contracts.ts";
import {
  DurableError,
  syncReceipt,
  type Outputs,
  type RecordedOutputs,
  type TrackedFile,
} from "./idempotency-durable.ts";
import { withBeforeWrite } from "./slice-router/wrote.ts";

type Output = { status: number; stdout: string; stderr: string };
type Reservation = { fingerprint: string; ledger: string };
export type Receipt = {
  fingerprint: string;
  ledger: string | undefined;
  result: Output | undefined;
  /** Undefined when the recorded outputs have a shape only a durable replay refuses. */
  outputs: RecordedOutputs | undefined;
  /** `forge_range`, which a landing over a live range records. */
  range: PyJson | undefined;
};
/** `message` is the text Python's CLI prints after `action: `. */
export type Outcome = { result: Output } | { code: -32000 | -32603; message: string } | undefined;
export type Completion = { forge_range?: unknown; result: Output } & Outputs;
/** A call that stopped once its key was reserved, with the text that replaces `INTERRUPTED`. */
export type Stopped = { stopped: string };
/** Whether a stored result still stands: it, the hold that replaces it, or `undefined` for Python. */
export type Revalidate = (previous: Output, range: unknown) => Output | undefined;
type Caller = { cwd: string; env: NodeJS.ProcessEnv };
/** The first run, or the check of a stored result as well. */
export type Beside = "run" | "always";
type Options = {
  durable?: Caller | undefined;
  revalidate?: Revalidate | undefined;
  /** Asked only for a key with no receipt, before the store writes: `false` leaves it unused. */
  admit?: (() => boolean) | undefined;
  /** What also writes in the directory that holds the store, if anything does. */
  beside?: Beside | undefined;
};
/** Inside `beforeEffects`, as ahead of a batch, a backend only reads: it gives `undefined` for a call
 * that is Python's, and calls `markLock` before the first change that any other call makes. */
export type IdempotencyBackend = (
  root: string,
  key: string,
  days: number,
  reservation: Reservation,
  invoke: () => Completion | Stopped | undefined,
  options?: Options,
) => Outcome;
/** One key's receipt in a store, used while the store's lock is held. */
type Slot = {
  /** The file `durability: on` syncs. */
  path: string;
  read: () => Receipt | undefined;
  /** When the receipt last changed, in milliseconds. */
  written: () => number;
  write: (text: string, finished: boolean) => void;
};

const INTERRUPTED =
  "inspect the interrupted mutation and its receipt before retrying with a fresh key";
const CONFLICT =
  "reuse the original command and arguments for this key or pass a new --idempotency-key";
export const UNREAD =
  "restore access to the idempotency receipts directory and check the mutation state before retrying";
export const refused = (message: string): Outcome => ({ code: -32000, message });

// Match json.dumps for the receipt schema, including separators and ASCII escapes.
function receiptText(value: unknown): string {
  if (Array.isArray(value)) return "[" + value.map(receiptText).join(", ") + "]";
  if (record(value)) {
    const fields = Object.entries(value).map(([k, v]) => JSON.stringify(k) + ": " + receiptText(v));
    return "{" + fields.join(", ") + "}";
  }
  return encode(value);
}
export function encode(value: unknown): string {
  const text = JSON.stringify(value);
  let ascii = "";
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    ascii += code < 127 ? text[i] : "\\u" + code.toString(16).padStart(4, "0");
  }
  return ascii;
}

/** A receipt only Python reads: a device, one behind a link, or a value the port cannot decide. */
export class PythonReceipt extends Error {}
/** A whole result, with a status only Python can print. */
export class PythonResult extends PythonReceipt {}
/** The receipt exists but its file cannot be read. */
export class UnreadReceipt extends Error {}
/** The receipt is JSON of a shape Python refuses. */
class InvalidReceipt extends Error {}
const unparsed = (error: unknown) => error instanceof PyValueError || error instanceof TypeError;
/** Whether Python raises a `ValueError` for a receipt that failed to read with `error`. */
export const isInvalid = (error: unknown): boolean =>
  error instanceof InvalidReceipt || unparsed(error);

function readResult(value: PyJson): Output {
  if (!isDict(value)) throw new InvalidReceipt();
  const status = get(value, "status");
  const stdout = get(value, "stdout");
  const stderr = get(value, "stderr");
  if (typeof stdout !== "string" || typeof stderr !== "string") throw new InvalidReceipt();
  if (status instanceof PyInt) throw new PythonResult();
  if (typeof status !== "number") throw new InvalidReceipt();
  return { status, stdout, stderr };
}

/** Null for a list Python refuses, undefined when the receipt has none. */
function readStreams(value: PyJson | undefined): string[] | null | undefined {
  if (value === undefined) return undefined;
  if (!isList(value)) return null;
  const paths: string[] = [];
  for (const path of value) {
    if (typeof path !== "string") return null;
    paths.push(path);
  }
  return paths;
}

function readFiles(value: PyJson | undefined): TrackedFile[] | null | undefined {
  if (value === undefined) return undefined;
  if (!isList(value)) return null;
  const files: TrackedFile[] = [];
  for (const file of value) {
    if (!isDict(file)) return null;
    const path = get(file, "path");
    const transient = get(file, "transient");
    if (typeof path !== "string" || typeof transient !== "boolean") return null;
    files.push({ path, transient });
  }
  return files;
}

function readOutputs(data: PyObject): RecordedOutputs | undefined {
  const streams = readStreams(get(data, "streams"));
  const files = readFiles(get(data, "files"));
  return streams === null || files === null ? undefined : { streams, files };
}

/** `_read_receipt` on its text: `json.loads`, then the same shape checks. */
export function parseReceipt(text: string): Receipt {
  const data = pyJsonLoads(text, false, true);
  if (!isDict(data)) throw new InvalidReceipt();
  const fingerprint = get(data, "fingerprint");
  const ledger = get(data, "ledger");
  if (typeof fingerprint !== "string") throw new InvalidReceipt();
  if (ledger !== undefined && (typeof ledger !== "string" || !isAbsolute(ledger)))
    throw new InvalidReceipt();
  const result = get(data, "result");
  return {
    fingerprint,
    ledger,
    result: result === undefined ? undefined : readResult(result),
    outputs: readOutputs(data),
    range: get(data, "forge_range"),
  };
}

function unreadable(error: unknown): Outcome {
  if (error instanceof PythonReceipt || error instanceof Defer) return undefined;
  if (error instanceof UnreadReceipt) return refused(UNREAD);
  return refused(
    `inspect the ${unparsed(error) ? "unreadable" : "invalid"} idempotency receipt before retrying the mutation`,
  );
}

/**
 * What a stored receipt leads to: `settled` is an answer from the receipt alone (a refusal or a
 * failed result), `replay` a result that a gate checks first, and `rerun` a new run.
 */
export type Standing = "settled" | "replay" | "rerun";
/** What `settle` would do with this key's receipt. Throws for one only Python reads. */
export function standing(slot: Slot, expiry: number, fingerprint: string): Standing {
  let receipt: Receipt | undefined;
  try {
    receipt = slot.read();
  } catch (error) {
    if (unreadable(error)) return "settled";
    throw error;
  }
  if (!receipt) return "rerun";
  if (receipt.result === undefined) return "settled";
  if (slot.written() <= expiry) return "rerun";
  return receipt.fingerprint === fingerprint && receipt.result.status === 0 ? "replay" : "settled";
}

/** Replays, refuses or runs the mutation once. The caller holds the lock that covers `slot`. */
export function settle(
  slot: Slot,
  expiry: number,
  reservation: Reservation,
  invoke: () => Completion | Stopped | undefined,
  { durable, revalidate }: Options,
  state: { published: boolean },
): Outcome {
  let existing: Receipt | undefined;
  try {
    existing = slot.read();
  } catch (error) {
    return unreadable(error);
  }
  if (existing && (existing.result === undefined || slot.written() > expiry)) {
    if (existing.fingerprint !== reservation.fingerprint) return refused(CONFLICT);
    if (durable)
      syncReceipt(slot.path, existing.ledger ?? reservation.ledger, existing.outputs, durable);
    if (!existing.result) return refused(INTERRUPTED);
    if (!revalidate) return { result: existing.result };
    const range = existing.range === undefined ? undefined : toJson(existing.range);
    const checked = revalidate(existing.result, range);
    return checked && { result: checked };
  }
  const output = withBeforeWrite(
    () => {
      slot.write(receiptText(reservation), false);
      state.published = true;
    },
    invoke,
    durable !== undefined,
  );
  if (!output || !("result" in output))
    return state.published ? { code: -32603, message: output?.stopped ?? INTERRUPTED } : undefined;
  slot.write(receiptText({ ...reservation, ...output }), true);
  state.published = true;
  const { streams, files } = output;
  if (durable) syncReceipt(slot.path, reservation.ledger, { streams, files }, durable);
  return { result: output.result };
}

const durableErrors = new WeakSet<object>();
export const isDurableFailure = (outcome: unknown): boolean =>
  typeof outcome === "object" && outcome !== null && durableErrors.has(outcome);

/** Undefined only while nothing was reserved: a failure after that must not reach Python. */
export function attempt(run: (state: { published: boolean }) => Outcome): Outcome {
  const state = { published: false };
  try {
    return run(state);
  } catch (error) {
    if (error instanceof DurableError) {
      const outcome = refused(error.message);
      if (outcome) durableErrors.add(outcome);
      return outcome;
    }
    return state.published ? { code: -32603, message: INTERRUPTED } : undefined;
  }
}
