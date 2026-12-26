// `orch_gate_state.py` records and `<ledger>.gates.json`. The index lock is the SQLite lock file Python shares (`gatesLockPath`).
import { readFileSync, statSync } from "node:fs";

import { JsonDecodeError, PyOSError } from "../landing/forge/errors.ts";
import { pyDumpsCompact as compact } from "../landing/forge/executable.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";
import type { PyJson, PyObject } from "../landing/forge/py-json.ts";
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
import { deferNow } from "../shared/result.ts";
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

const GATE_RECORD_WARNING =
  "note: gate telemetry could not be recorded; restore the local ledger and gate index";

export type GatePorts = {
  files: Pick<StateFiles, "realpath" | "exists" | "makedirs" | "unlink" | "atomicText">;
  locks: Pick<Locks, "lock" | "tryLock">;
  clock: SleepClock;
  ledger: string;
  append: Append;
  print: (line: string) => void;
};

/** `json.load` of the index: `{}` when missing, `null` when it is not UTF-8 JSON. */
function load(index: string): PyJson {
  let bytes: Buffer;
  try {
    const info = statSync(index);
    if (!info.isFile() && !info.isDirectory()) deferNow("gate index is not a plain file");
    bytes = readFileSync(index);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Map();
    throw error;
  }
  try {
    return pyJsonLoads(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch (error) {
    if (error instanceof JsonDecodeError || error instanceof TypeError) return null;
    throw error;
  }
}

/** `core._sqlite_lock` gives up after this long with `OSError(EIO)`; here it is a `PyTimeoutError`, the same note. */
const LOCK_WAIT_SECONDS = 30;

/** A parsed ledger row as its line, with the writer's three fields; floats and key order stay. */
export function parsedLine(
  row: Iterable<[string, PyJson]>,
  seal: { host: string; key: string; version: string },
): string {
  const event = new Map(row);
  event.set("host_id", seal.host).set("idempotency_key", seal.key);
  return `${compact(event.set("skill_version", seal.version))}\n`;
}

type State = Map<string, PyJson>; // every value passed `validEntry`
function withState(ports: GatePorts, create: boolean, work: (state: State | null) => void): void {
  const { files } = ports;
  const deadline = ports.clock.monotonic() + LOCK_WAIT_SECONDS;
  for (;;) {
    const index = `${files.realpath(ports.ledger)}.gates.json`;
    if (create) files.makedirs(pySplit(index)[0]);
    else if (!files.exists(index)) return work(null);
    const changed = boundedLock(ports.locks, ports.clock, gatesLockPath(index), deadline, () => {
      // Re-resolve under the lock so a repointed symlink releases and rebuilds on the current target.
      if (`${files.realpath(ports.ledger)}.gates.json` !== index) return true;
      const loaded = load(index);
      const state = new Map<string, PyJson>();
      if (isDict(loaded))
        for (const [key, entry] of loaded) if (validEntry(key, entry)) state.set(key, entry);
      if (!isDict(loaded) || state.size !== loaded.size)
        ports.print("note: invalid gate index entries ignored");
      work(state);
      if (state.size === 0) {
        try {
          files.unlink(index);
        } catch (error) {
          if (!(error instanceof PyFileNotFoundError)) throw error;
        }
      } else if (!sameItem(state, loaded)) files.atomicText(index, `${compact(state)}\n`);
      return false;
    });
    if (!changed) return;
    if (ports.clock.monotonic() >= deadline) throw new PyOSError("gate target kept changing");
  }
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
  repo: () => string;
  now: () => { stamp: string; micros: number };
  inputs: () => PyJson;
  inputDigest?: string;
  retryAfter: string | null;
  grants: PyObject;
  manual?: string; // `passed(manual=...)`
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

export type Hold = { reason: string; action?: string; followups?: readonly PyObject[] };

/** `_Gate.hold` (no action print or `_revalidate_only`); with no `hold`, `_Gate.passed`. */
export function recordGate(ports: GatePorts, gate: Gate, hold: Hold | null): void {
  quietly(ports, () => {
    withState(ports, hold !== null, (state) => {
      if (state === null || (hold === null && state.size === 0)) return;
      const ref = `${gateRepoLabel(gate.repo())}/${gateLabel(gate.label)}`;
      const key = `${gate.gate}:${ref}`;
      const previous = state.get(key) as PyObject | undefined;
      if (hold === null && previous === undefined) return;
      const now = gate.now();
      const digest =
        gate.inputDigest ??
        (() => {
          const inputs = gate.inputs();
          return inputs === null ? null : gateDigest(inputs);
        })();
      if (hold !== null) {
        state.set(
          key,
          new Map<string, PyJson>([
            ["gate", gate.gate],
            ["ref", ref],
            ["reason", hold.reason],
            ["inputs", digest],
            ["grants", gate.grants],
            ["retry_after", gate.retryAfter],
            [
              "followups",
              sortedText((hold.followups ?? []).map(gateFollowup)).map((s): PyJson => s),
            ],
          ]),
        );
        const before = previous === undefined ? undefined : previousInputs(previous);
        const detail = holdDetail(gate.gate, hold.reason, hold.action);
        const decision = { gate: gate.gate, ref, reason: hold.reason, ts: now.stamp };
        if (previous?.get("reason") !== hold.reason || before !== digest)
          appendGate(ports.append, decision, detail);
        return;
      }
      const reason = resolution(gate, previous as PyObject, digest, now.micros);
      appendGate(ports.append, { gate: gate.gate, ref, reason, ts: now.stamp });
      state.delete(key);
    });
  });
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
