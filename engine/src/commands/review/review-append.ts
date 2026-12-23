// The review row a turn appends: _append_review (orch_review_rounds.py), the inherited ref identity
// (inherited_ref, orch_gate_identity_refs.py), and the store's write of one decision row (_write_rows
// and _encode_event, orch_store.py and orch_ledger.py) on a single-layout ledger, rotated at the
// size the assets set. The identity decoration and the write admission are the caller's ports.
import { randomUUID } from "node:crypto";

import { pythonRegex } from "../../parity/regex.ts";
import { safeRef } from "../ledger/attempt.ts";
import { AppendFailed, appendLine, hostId, ledgerPath } from "../ledger/store.ts";
import { isMap, put, truthy } from "./projection.ts";
import type { Row } from "./projection.ts";
import { Defer } from "./report-text.ts";
import { reviewRotation } from "./review-storage.ts";
import type { StorageAssets } from "./review-storage.ts";
import { indexKey } from "./row-types.ts";

const VERSION = pythonRegex(String.raw`^(?:[0-9]+\.[0-9]+\.[0-9]+|unknown)\Z`);
const DROPPED = ["idempotency_key", "_adjudications"];

/** `inherited_ref(previous)`: a repeated turn keeps its first row's identity, never the checkout's. */
export function inheritedRef(previous: Row): unknown {
  if (Object.hasOwn(previous, "ref_identity")) return previous.ref_identity;
  const value = previous.ref;
  if (typeof value !== "string" || value === "")
    return { version: 1, kind: "unverified", item_kind: "unknown", item_id: "", claim: "" };
  // `_claim` and the 64-character rule need the identity rules; a plain local name has neither.
  if (!safeRef(value)) throw new Defer("the inherited ref identity needs the claim rules");
  return { version: 1, kind: "local", namespace: previous.repo ?? null, local_id: value };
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

/** The JSON string with every code unit outside printable ASCII escaped, as `ensure_ascii` does. */
function asciiString(value: string): string {
  const text = JSON.stringify(value);
  let out = "";
  for (let index = 0; index < text.length; index++) {
    const code = text.charCodeAt(index);
    out += code < 0x7f ? text.charAt(index) : "\\u" + code.toString(16).padStart(4, "0");
  }
  return out;
}

/** `json.dumps(value, separators=(",", ":"))`; a value JS cannot write as Python does defers. */
function dumps(value: unknown): string {
  if (typeof value === "string") return asciiString(value);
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
    return `${asciiString(key)}:${dumps(item)}`;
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
  /** fsync the row (default true). */
  readonly durable?: boolean;
  readonly key?: () => string;
}

/** The admission's hold, thrown inside the writers' lock so that nothing is written. */
class Held extends Error {}

/** The store's append of one review row, and `check`, what defers it with no lock and no row. */
export interface ReviewWrite {
  (row: Row, admit: () => string | undefined, ready?: () => void): string | undefined;
  /** Defers when the assets set ledger storage the port does not mirror, the skill version needs
   *  Python, the host identity is not yet created, or the ledger is split or ordered; a ledger
   *  folder not created yet holds no ledger, and a ledger at the rotation size passes, since the
   *  append rotates it. The append checks them again under its writers' lock (a2b-r2 F2). */
  readonly check: () => void;
}

/** What the store throws before the first byte: its own deferral, or any other failure as one. */
const deferral = (error: unknown): Defer =>
  error instanceof Defer ? error : new Defer("the store defers the review row", { cause: error });
const missing = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code === "ENOENT";

/** The store's append of one review row after `admit` passes under its writers' lock, or `admit`'s
 *  hold with nothing written. A ledger at the assets' rotation size rotates under the lock first, as
 *  Python's does. `Defer` before any byte: the assets set storage the port does not mirror, the
 *  ledger is split or ordered, its writers' lock is busy, the host identity is not yet created, or
 *  `admit` throws. `ready` runs after all of them, right before the first byte, and what it raises
 *  is raised as it is. After the first byte, `AppendFailed`. */
export function reviewWriter(path: string, assets: StorageAssets, env: WriterEnv): ReviewWrite {
  const rotation = () => reviewRotation(assets, env.env);
  const check = () => {
    try {
      rotation();
      if (!VERSION.test(env.skillVersion)) throw new Defer("the skill version needs Python");
      hostId(env.env);
      ledgerPath(path, true); // only its realpath of the ledger's folder fails with ENOENT
    } catch (error) {
      if (!missing(error)) throw deferral(error);
    }
  };
  const write = (row: Row, admit: () => string | undefined, ready?: () => void) => {
    const store = { begun: false };
    try {
      const rotateAt = rotation();
      const real = ledgerPath(path, true);
      const host = hostId(env.env);
      const key = env.key?.() ?? randomUUID().replaceAll("-", "");
      const line = reviewLine(row, { host, key, version: env.skillVersion });
      const admitted = () => {
        const held = admit();
        if (held !== undefined) throw new Held(held);
      };
      const begin = () => {
        store.begun = true;
        ready?.();
      };
      appendLine(real, line, env.durable !== false, admitted, begin, rotateAt);
      return undefined;
    } catch (error) {
      if (error instanceof Held) return error.message;
      // Only a failure after the first byte is an AppendFailed; anything earlier wrote nothing.
      if (store.begun || error instanceof AppendFailed) throw error;
      throw deferral(error);
    }
  };
  return Object.assign(write, { check });
}
