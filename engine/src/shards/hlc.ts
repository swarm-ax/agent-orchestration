// Hybrid Logical Clock: wall milliseconds, a logical counter and a node id.
// Encoded as "<12 hex wall>-<4 hex counter>-<node>", so bytewise order equals compare().
export type Hlc = { readonly wall: number; readonly counter: number; readonly node: string };

export class HlcDriftError extends Error {}

export const ALNUM = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
const COUNTERS = 0x10000;

export function onlyChars(text: string, allowed: string): boolean {
  return text.split("").every((char) => allowed.includes(char));
}

/** Node ids (and host directories) use 1-64 characters from [0-9A-Za-z_]. */
export function validNode(node: string): boolean {
  return node.length > 0 && node.length <= 64 && onlyChars(node, `${ALNUM}_`);
}

const below = (value: number, limit: number) =>
  Number.isSafeInteger(value) && value >= 0 && value < limit;

function checked(value: Hlc): Hlc {
  if (!below(value.wall, 2 ** 48) || !below(value.counter, COUNTERS) || !validNode(value.node))
    throw new RangeError(
      "Invalid HLC; action: use a wall below 2^48 ms, counter below 65536 and a [0-9A-Za-z_] node",
    );
  return value;
}

export function zero(node: string): Hlc {
  return checked({ wall: 0, counter: 0, node });
}

export function compare(a: Hlc, b: Hlc): number {
  if (a.wall !== b.wall) return a.wall < b.wall ? -1 : 1;
  if (a.counter !== b.counter) return a.counter < b.counter ? -1 : 1;
  return a.node === b.node ? 0 : a.node < b.node ? -1 : 1;
}

export function encode(value: Hlc): string {
  const { wall, counter, node } = checked(value);
  return `${wall.toString(16).padStart(12, "0")}-${counter.toString(16).padStart(4, "0")}-${node}`;
}

export function decode(text: string): Hlc | undefined {
  const [wall = "", counter = "", node = "", ...rest] = text.split("-");
  if (wall.length !== 12 || counter.length !== 4 || rest.length > 0 || !validNode(node))
    return undefined;
  if (!onlyChars(wall + counter, "0123456789abcdef")) return undefined;
  return { wall: Number.parseInt(wall, 16), counter: Number.parseInt(counter, 16), node };
}

/** The join of two clock states: the later one in total order. Commutative, associative, idempotent. */
export function join(a: Hlc, b: Hlc): Hlc {
  return compare(a, b) >= 0 ? a : b;
}

/** Stamp a local event: strictly after `last`, never behind the physical clock. */
export function send(last: Hlc, physical: number): Hlc {
  const wall = Math.max(last.wall, Math.floor(physical));
  if (wall !== last.wall) return checked({ wall, counter: 0, node: last.node });
  const counter = (last.counter + 1) % COUNTERS;
  return checked({ wall: counter === 0 ? wall + 1 : wall, counter, node: last.node });
}

/**
 * Observe a remote stamp; the clock keeps its own node, so the next send() orders after both.
 * Rejects stamps more than `maxDriftMs` ahead of the physical clock.
 */
export function receive(last: Hlc, remote: Hlc, physical: number, maxDriftMs: number): Hlc {
  if (!(checked(remote).wall <= physical + maxDriftMs))
    throw new HlcDriftError(
      "HLC drift; action: fix the peer clock or raise preferences.storage.max_drift_ms",
    );
  const later = join(last, remote);
  return later === last ? last : { wall: later.wall, counter: later.counter, node: last.node };
}
