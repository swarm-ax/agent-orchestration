// The review row a turn appends: _append_review (orch_review_rounds.py), the inherited ref identity
// (inherited_ref, orch_gate_identity_refs.py), and the store's write of one decision row (_write_rows
// and _encode_event, orch_store.py and orch_ledger.py), rotated at the
// size the assets set. The identity decoration and the write admission are the caller's ports.
import { randomUUID } from "node:crypto";
import { lstatSync } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { parsedLine } from "../ledger/gate-state.ts";
import {
  AppendFailed,
  appendLine,
  hostLine,
  ledgerPath,
  prepareHostId,
  rolledUp,
  stringifyJsonAscii,
  type LedgerLock,
} from "../ledger/store.ts";
import { dedupScansBoth, hasDuplicate } from "./ledger-dedup.ts";
import { isMap, put, truthy, type Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { appendReviewStream, reviewRotation, type StorageAssets } from "./review-storage.ts";
import { indexKey } from "./row-types.ts";

const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);
const SHORT_CLAIM = pythonRegex(String.raw`\A(?:pr[-_ #]+|#)?[0-9]+\Z`, "i");
const HTTP_DASH_CLAIM = pythonRegex(String.raw`\Ahttps?:-`, "i");
const LOCAL_PATH = pythonRegex(String.raw`\A(?:[/~\\]|\.\.?/|[A-Za-z]:[\\/])`);
const DROPPED = ["idempotency_key", "_adjudications"];

const unverifiedRef = (): Row => ({
  version: 1,
  kind: "unverified",
  item_kind: "unknown",
  item_id: "",
  claim: "",
});

/** Whether Python's `_claim(core, value)` returns a non-None tuple. */
function isClaimRef(value: string): boolean {
  return (
    value.includes("://") ||
    value.includes("#") ||
    SHORT_CLAIM.test(value) ||
    HTTP_DASH_CLAIM.test(value)
  );
}

/** Python `len(str)`: Unicode code points rather than UTF-16 code units. */
function codePointLength(value: string): number {
  let count = 0;
  for (
    let index = 0;
    index < value.length;
    index += (value.codePointAt(index) ?? 0) > 0xffff ? 2 : 1
  )
    count += 1;
  return count;
}

/** Python `re.split(r"[/\\]", value.rstrip("/\\"))[-1]` for local filesystem paths. */
function stripLocalPath(value: string): string {
  let end = value.length;
  while (end > 0 && (value[end - 1] === "/" || value[end - 1] === "\\")) end -= 1;
  let start = end;
  while (start > 0 && value[start - 1] !== "/" && value[start - 1] !== "\\") start -= 1;
  return value.slice(start, end);
}

/** `inherited_ref(previous)`: a repeated turn keeps its first row's identity, never the checkout's. */
export function inheritedRef(previous: Row): unknown {
  if (Object.hasOwn(previous, "ref_identity")) return previous.ref_identity;
  const value = Object.hasOwn(previous, "ref") ? previous.ref : undefined;
  if (typeof value !== "string" || value === "") return unverifiedRef();
  if (isClaimRef(value) || codePointLength(value) === 64) return unverifiedRef();
  const repo = Object.hasOwn(previous, "repo") ? (previous.repo ?? null) : null;
  const localId = LOCAL_PATH.test(value) ? stripLocalPath(value) : value;
  return { version: 1, kind: "local", namespace: repo, local_id: localId };
}

/** `_append_review`: `effective` with the fields it sets, and the row it hands to `_append_ledger`. */
export function appendedReview(
  effective: Row,
  previous: Row,
  added: readonly string[],
  now: string,
): { readonly effective: Row; readonly row: Row } {
  const next: Record<string, unknown> = { ...effective };
  const repeated = truthy(previous);
  if (repeated) put(next, "ref_identity", inheritedRef(previous));
  put(next, "exact_run", true);
  put(next, "ts", truthy(previous.ts) ? previous.ts : now);
  delete next.resolves_added;
  delete next.resolves_amended_at;
  if (repeated && added.length > 0) {
    put(next, "resolves_added", [...added]);
    put(next, "resolves_amended_at", now);
  }
  const row = Object.fromEntries(Object.entries(next).filter(([key]) => !DROPPED.includes(key)));
  return { effective: next, row };
}

/** `json.dumps(value, separators=(",", ":"))`; a value JS cannot write as Python does defers. */
function dumps(value: unknown): string {
  if (typeof value === "string") return stringifyJsonAscii(value);
  if (value === null || typeof value === "boolean") return JSON.stringify(value);
  if (typeof value === "number") {
    if (!Number.isSafeInteger(value) || Object.is(value, -0))
      throw new Defer("a review row holds a float or an integer past 2**53");
    return String(value);
  }
  if (Array.isArray(value)) return `[${value.map((item: unknown) => dumps(item)).join(",")}]`;
  if (!isMap(value) || Object.getPrototypeOf(value) !== Object.prototype)
    throw new Defer("a review row holds a value JSON cannot carry");
  const parts = Object.entries(value).map(([key, item]) => {
    if (indexKey(key)) throw new Defer("a review row holds an integer-like key");
    if (item === undefined) throw new Defer("a review row holds an undefined field");
    return `${stringifyJsonAscii(key)}:${dumps(item)}`;
  });
  return `{${parts.join(",")}}`;
}

/** `_write_rows` and `_encode_event` without a ledger order: the row with the host, a fresh
 *  idempotency key and the skill version, as the line the store appends. */
export function reviewLine(row: Row, seal: { host: string; key: string; version: string }): string {
  if (!VERSION.test(seal.version)) throw new Defer("the skill version needs Python");
  const event: Record<string, unknown> = { ...row };
  put(event, "host_id", seal.host);
  put(event, "idempotency_key", seal.key);
  put(event, "skill_version", seal.version);
  return dumps(event) + "\n";
}

/** AO_HOST_ID, XDG_STATE_HOME and HOME locate the host identity; `key` is `uuid.uuid4().hex`. */
export interface WriterEnv {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly skillVersion: string;
  readonly written?: () => void;
  /** fsync the row (default true). */
  readonly durable?: boolean;
  readonly key?: () => string;
  readonly locks?: LedgerLock | undefined;
  /** Only callers prepared for layout transitions may opt in. */
  readonly ordered?: boolean;
  /** Skip appending when an existing row on the canonical ledger matches all keys (`_append_ledger`). */
  readonly dedupKeys?: readonly string[] | undefined;
}

/** The admission's hold, thrown inside the writers' lock so that nothing is written. */
class Held extends Error {}
/** A duplicate row detected under the writers' lock so that nothing is written. */
class Deduped extends Error {}

/** The store's append of one review row, and `check`, what defers it with no lock and no row. */
export interface ReviewWrite {
  /** A `companion` goes in the same write, right after its row; `preceding` rows go right before it. */
  (
    row: Row,
    admit: () => string | undefined,
    ready?: () => void,
    companion?: Row,
    preceding?: readonly Row[],
  ): string | undefined;
  /** Defers when the assets set ledger storage the port does not mirror, the skill version needs
   *  Python, the host identity is not yet created, the default writer sees a split or ordered ledger, its path is not a
   *  plain file, or it is due to rotate beside a rollup; a ledger folder not created yet holds no
   *  ledger, and a ledger at the rotation size passes, since the append rotates it. The append
   *  checks them again (a2b-r2 F2, rw-r1 F2). */
  readonly check: () => void;
}

/** What the store throws before the first byte: its own deferral, or any other failure as one. */
const deferral = (error: unknown): Defer =>
  error instanceof Defer ? error : new Defer("the store defers the review row", { cause: error });
const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** Before taking the writers' lock, review append delegates rotation beside a rollup to Python.
 *  `ledgerPath` already checked that the ledger path can be used as a regular file. */
function unlocked(real: string, rotateAt: number): void {
  const size = lstatSync(real, { throwIfNoEntry: false })?.size ?? 0;
  if (rotateAt > 0 && size >= rotateAt && rolledUp(real))
    throw new Defer("rotated ledger segments");
}

/** The ledger file under the writers' lock, before the store opens it. */
interface Seen {
  readonly real: string;
  readonly ino: number;
  readonly dev: number;
}

/** Whether the file `seen` named has left its name: the rotation renamed it to an archive. */
function renamed(seen: Seen | undefined): boolean {
  if (seen === undefined) return false;
  try {
    const now = lstatSync(seen.real, { throwIfNoEntry: false });
    return now === undefined || now.ino !== seen.ino || now.dev !== seen.dev;
  } catch {
    return true;
  }
}

/** The store's append of one review row after `admit` passes under its writers' lock, or `admit`'s
 *  hold with nothing written. A ledger at the assets' rotation size rotates under the lock first, as
 *  Python's does. `Defer` while nothing changed: what `check` defers on, the writers' lock is busy,
 *  `admit` throws, or the rotation fails before its rename. `ready` runs after all of them, right
 *  before the first byte, and what it raises is raised as it is. After the rotation's rename or the
 *  first byte, `AppendFailed` (rw-r1 F1). */
export function reviewWriter(path: string, assets: StorageAssets, env: WriterEnv): ReviewWrite {
  const rotation = () => reviewRotation(assets, env.env, env.ordered);
  const check = () => {
    try {
      const rotateAt = rotation();
      if (!VERSION.test(env.skillVersion)) throw new Defer("the skill version needs Python");
      prepareHostId(env.env);
      const real = ledgerPath(path, true, env.ordered);
      if (env.ordered !== true) unlocked(real, rotateAt); // only the realpath of its folder fails with ENOENT
    } catch (error) {
      if (!missing(error)) throw deferral(error);
    }
  };
  const write = (
    row: Row,
    admit: () => string | undefined,
    ready?: () => void,
    companion?: Row,
    preceding?: readonly Row[],
  ) => {
    const store: { begun: boolean; seen?: Seen } = { begun: false };
    try {
      const rotateAt = rotation();
      const real = ledgerPath(path, true, env.ordered);
      const keys: string[] = [];
      const lineOf = (ordered = false) =>
        hostLine(env.env, (id) => {
          const sealed = (event: Row, index: number) => {
            const key = keys[index] ?? env.key?.() ?? randomUUID().replaceAll("-", "");
            keys[index] = key;
            const seal = { host: id, key, version: env.skillVersion };
            if (event instanceof Map) return parsedLine(event, seal, ordered);
            if (!ordered) return reviewLine(event, seal);
            const copy = { ...event };
            delete copy._ledger_order;
            return reviewLine(copy, seal);
          };
          return [...(preceding ?? []), row, ...(companion === undefined ? [] : [companion])]
            .map(sealed)
            .join("");
        });
      const line = env.ordered === true ? undefined : lineOf();
      if (env.ordered !== true) unlocked(real, rotateAt);
      const dedupKeys = env.dedupKeys ?? [];
      const skipDedup = () => {
        if (hasDuplicate(real, row, dedupKeys)) throw new Deduped();
      };
      const admitted = () => {
        const held = admit();
        if (held !== undefined) throw new Held(held);
        const found = lstatSync(real, { throwIfNoEntry: false });
        if (found !== undefined) store.seen = { real, ino: found.ino, dev: found.dev };
      };
      const begin = () => {
        store.begun = true;
        ready?.();
      };
      if (line === undefined) {
        const outcome: { hold: string | undefined; skipped: boolean } = {
          hold: undefined,
          skipped: false,
        };
        appendReviewStream(
          assets,
          real,
          {
            rotateAt,
            durable: env.durable !== false,
            skipBothLocks: dedupScansBoth(row, dedupKeys),
            skip: () => {
              if (!hasDuplicate(real, row, dedupKeys)) return false;
              outcome.skipped = true;
              return true;
            },
            guard: () => {
              outcome.hold = admit();
              return outcome.hold === undefined;
            },
            ready: begin,
            ...(env.locks === undefined ? {} : { locks: env.locks }),
          },
          (ordered) => [lineOf(ordered)],
        );
        if (outcome.skipped) return undefined;
        if (outcome.hold !== undefined) return outcome.hold;
      } else
        appendLine(
          real,
          line,
          env.durable !== false,
          admitted,
          begin,
          rotateAt,
          env.locks,
          skipDedup,
        );
      env.written?.();
      return undefined;
    } catch (error) {
      if (error instanceof Deduped) return undefined;
      if (error instanceof Held) return error.message;
      // Only a failure after the rotation's rename or the first byte is an AppendFailed; anything
      // earlier changed nothing.
      if (store.begun || error instanceof AppendFailed) throw error;
      if (renamed(store.seen))
        throw new AppendFailed(`rotating the ledger failed: ${(error as Error).message}`);
      throw deferral(error);
    }
  };
  return Object.assign(write, { check });
}
