// `orch_gate_state.py` records and `<ledger>.gates.json`. The index lock is the SQLite lock file Python shares (`gatesLockPath`).

import { pythonRegex } from "../../parity/regex.ts";
import {
  closeSync,
  constants,
  fstatSync,
  openSync,
  readDescriptor,
  statSync,
  readRegularFile,
} from "../../regular-file.ts";
import { JsonDecodeError, PyOSError } from "../landing/forge/errors.ts";
import { pyDumpsCompact as compact } from "../landing/forge/executable.ts";
import { isDict, pyJsonLoads, type PyJson, type PyObject } from "../landing/forge/py-json.ts";
import { sameItem, sortedText } from "../landing/forge/py-value.ts";
import {
  boundedLock,
  gatesLockPath,
  PyFileNotFoundError,
  pySplit,
  type Locks,
  type SleepClock,
  type StateFiles,
} from "../landing/forge/state-files.ts";
import { Deferral, deferNow } from "../shared/result.ts";
import {
  appendGate,
  gateDigest,
  gateFollowup,
  gateLabel,
  gateRepoLabel,
  holdDetail,
  instant,
  validEntry,
  type Append,
} from "./gate-rows.ts";
import { AppendFailed } from "./store.ts";

export const GATE_RECORD_WARNING =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";

export type GatePorts = {
  files: Pick<StateFiles, "realpath" | "exists" | "makedirs" | "unlink" | "atomicText">;
  locks: Pick<Locks, "lock" | "tryLock">;
  clock: SleepClock;
  ledger: string;
  plainIndex?: boolean;
  checkIndex?: (index: PyObject) => void;
  append: Append;
  print: (line: string) => void;
};

function readPlainIndex(index: string): Buffer {
  const fd = openSync(index, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  try {
    const info = fstatSync(fd);
    if (!info.isFile() || (info.mode & 0o444) === 0)
      deferNow("gate index is not a readable plain file");
    return readDescriptor(fd);
  } finally {
    closeSync(fd);
  }
}

/** Missing indexes return undefined. Invalid UTF-8 or JSON returns null. */
function load(index: string, plain: boolean): PyJson | undefined {
  let bytes: Buffer;
  try {
    if (plain) bytes = readPlainIndex(index);
    else {
      const info = statSync(index);
      if (!info.isFile() && !info.isDirectory()) deferNow("gate index is not a plain file");
      bytes = readRegularFile(index);
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
  try {
    return pyJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (error) {
    if (error instanceof JsonDecodeError || error instanceof TypeError) return null;
    throw error;
  }
}

const simpleRetry = pythonRegex(
  String.raw`^[0-9]{4}-[0-9]{2}-[0-9]{2}T(?:[01][0-9]|2[0-3]):[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})?\Z`,
);

function checkRetryDates(loaded: PyJson): void {
  if (!isDict(loaded)) return;
  for (const [key, entry] of Array.from(loaded)) {
    if (!validEntry(key, entry)) continue;
    const retry = entry.get("retry_after") ?? null;
    if (retry === null) continue;
    if (typeof retry !== "string" || !simpleRetry.test(retry) || instant(retry) === undefined)
      deferNow("gate retry timestamp needs Python");
  }
}

/** Admit plain indexes using the same reader as the locked write. */
export function checkPlainGateIndex(index: string): void {
  checkRetryDates(load(index, true) ?? null);
}

function strictIndex(loaded: PyJson): PyObject {
  if (!isDict(loaded)) deferNow("gate index is not a readable UTF-8 JSON object");
  loaded.forEach((entry, key) => {
    if (!validEntry(key, entry)) deferNow("gate index needs Python");
  });
  checkRetryDates(loaded);
  return loaded;
}

/** Uses the locked writer's validation, with no lock or mutation. */
export function precheckStrictGateIndex(index: string, check: (state: PyObject) => void): boolean {
  const loaded = load(index, true);
  if (loaded === undefined) return false;
  check(strictIndex(loaded));
  return true;
}

/** `core._sqlite_lock` gives up after this long with `OSError(EIO)`; here it is a `PyTimeoutError`, the same note. */
const LOCK_WAIT_SECONDS = 30;

/** A parsed ledger row as its line, with the writer's three fields; floats and key order stay. */
export function parsedLine(
  row: Iterable<[string, PyJson]>,
  seal: { host: string; key: string; version: string },
  ordered = false,
): string {
  const event = new Map(row);
  if (ordered) event.delete("_ledger_order");
  event.set("host_id", seal.host).set("idempotency_key", seal.key);
  return `${compact(event.set("skill_version", seal.version))}\n`;
}

type State = Map<string, PyJson>; // every value passed `validEntry`
function withState(
  ports: GatePorts,
  create: boolean,
  work: (state: State | null) => void,
  commit?: () => boolean,
): void {
  const { files } = ports;
  const index = `${files.realpath(ports.ledger)}.gates.json`;
  if (create) files.makedirs(pySplit(index)[0]);
  else if (commit === undefined && !files.exists(index)) return work(null);
  const deadline = ports.clock.monotonic() + LOCK_WAIT_SECONDS;
  boundedLock(ports.locks, ports.clock, gatesLockPath(index), deadline, () => {
    const loaded = load(index, ports.plainIndex === true || ports.checkIndex !== undefined);
    const entries = loaded === undefined ? new Map<string, PyJson>() : loaded;
    if (ports.checkIndex !== undefined) ports.checkIndex(strictIndex(entries));
    else if (ports.plainIndex === true) checkRetryDates(entries);
    const state = new Map<string, PyJson>();
    if (isDict(entries))
      entries.forEach((entry, key) => {
        if (validEntry(key, entry)) state.set(key, entry);
      });
    if (commit !== undefined && !commit()) return false;
    if (!isDict(entries) || state.size !== entries.size)
      ports.print("note: invalid gate index entries ignored");
    work(state);
    try {
      if (state.size === 0) files.unlink(index);
      else if (!sameItem(state, entries)) files.atomicText(index, `${compact(state)}\n`);
    } catch (error) {
      // The row may be on disk, so an errno `files` would defer on is Python's telemetry warning.
      if (error instanceof Deferral) throw new PyOSError(error.message);
      if (state.size > 0 || !(error instanceof PyFileNotFoundError)) throw error;
    }
    return true;
  });
}

function previousInputs(previous: PyObject): PyJson {
  // Python's `KeyError`, reported by its `except Exception` like any failed write.
  if (!previous.has("inputs")) throw new PyOSError("inputs");
  return previous.get("inputs") ?? null;
}

/** Python's `except Exception` around telemetry; a defer is not a failure and passes through. */
function quietly(ports: GatePorts, work: () => void): void {
  try {
    work();
  } catch (error) {
    const os = error instanceof AppendFailed || error instanceof PyOSError;
    if (!os && typeof (error as NodeJS.ErrnoException).errno !== "number") throw error;
    ports.print(GATE_RECORD_WARNING);
  }
}

export type Gate = {
  gate: string;
  label: string | null;
  checkoutRef?: string | undefined;
  repo: () => string;
  now: () => { stamp: string; micros: number };
  inputs: () => PyJson;
  inputDigest?: string | (() => string) | undefined;
  retryAfter: string | null;
  grants: PyObject;
  manual?: string | undefined; // `passed(manual=...)`
};

function resolution(gate: Gate, previous: PyObject, current: string | null, now: number): string {
  if (gate.manual !== undefined && gate.manual !== "") return `resolved-${gate.manual}`;
  const granted = previous.get("grants") as PyObject;
  for (const kind of ["exception", "association", "override"]) {
    const value = gate.grants.get(kind) ?? null;
    if (value !== null && !sameItem(granted.get(kind) ?? null, value)) return `resolved-${kind}`;
  }
  const retry = previous.get("retry_after") ?? null;
  if (retry !== null && typeof retry !== "string") deferNow("retry_after needs Python's str()");
  const deadline = instant(retry);
  if (deadline !== undefined && now >= deadline.micros) return "resolved-changed";
  const before = current === null ? null : previousInputs(previous);
  if (before === null) return "resolved-unclassified";
  return current === before ? "resolved-unchanged" : "resolved-changed";
}

export type Hold = {
  reason: string;
  action?: string;
  detail?: string;
  followups?: readonly PyObject[];
};

/** `_Gate.hold` (no action print or `_revalidate_only`); with no `hold`, `_Gate.passed`. */
export function recordGate(
  ports: GatePorts,
  gate: Gate,
  hold: Hold | null,
  commit?: () => boolean,
): void {
  const apply = (state: State | null) => {
    if (state === null || (hold === null && state.size === 0)) return;
    const ref = `${gateRepoLabel(gate.repo())}/${gateLabel(gate.label)}`;
    const key = `${gate.gate}:${ref}`;
    const previous = state.get(key) as PyObject | undefined;
    if (hold === null && previous === undefined) return;
    const now = gate.now();
    const given = typeof gate.inputDigest === "function" ? gate.inputDigest() : gate.inputDigest;
    const inputs = given === undefined ? gate.inputs() : null;
    const digest = given ?? (inputs === null ? null : gateDigest(inputs));
    if (hold !== null) {
      const followups = sortedText((hold.followups ?? []).map(gateFollowup));
      state.set(
        key,
        new Map<string, PyJson>([
          ["gate", gate.gate],
          ["ref", ref],
          ["reason", hold.reason],
          ["inputs", digest],
          ["grants", gate.grants],
          ["retry_after", gate.retryAfter],
          ["followups", followups.map((s): PyJson => s)],
        ]),
      );
      const before = previous === undefined ? undefined : previousInputs(previous);
      const detail = hold.detail ?? holdDetail(gate.gate, hold.reason, hold.action);
      const decision = { gate: gate.gate, ref, reason: hold.reason, ts: now.stamp };
      if (previous?.get("reason") !== hold.reason || before !== digest)
        appendGate(ports.append, decision, detail, gate.checkoutRef);
      return;
    }
    const reason = resolution(gate, previous as PyObject, digest, now.micros);
    appendGate(ports.append, { gate: gate.gate, ref, reason, ts: now.stamp });
    state.delete(key);
  };
  const work = () => withState(ports, hold !== null, apply, commit);
  if (commit === undefined) quietly(ports, work);
  else work();
}

export function followupsCleared(
  ports: GatePorts,
  entries: readonly PyObject[],
  stamp: string,
  reason = "resolved-followups-done",
): void {
  if (entries.length === 0) return;
  if (!["resolved-followups-done", "resolved-association"].includes(reason))
    return ports.print(GATE_RECORD_WARNING);
  quietly(ports, () => {
    const cleared = entries.map(gateFollowup);
    withState(ports, false, (state) => {
      for (const [key, value] of state ?? []) {
        const previous = value as PyObject;
        const held = previous.get("followups") as readonly string[];
        const left = [...cleared];
        const remaining = held.filter((digest) => {
          const at = left.indexOf(digest);
          return at < 0 || left.splice(at, 1).length === 0;
        });
        if (remaining.length === held.length) continue;
        if (remaining.length > 0)
          state?.set(key, new Map([...previous, ["followups", sortedText(remaining)]]));
        else {
          const [gate, ref] = [previous.get("gate") as string, previous.get("ref") as string];
          appendGate(ports.append, { gate, ref, reason, ts: stamp });
          state?.delete(key);
        }
      }
    });
  });
}
