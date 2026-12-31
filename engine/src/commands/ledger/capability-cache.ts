import { createHash } from "node:crypto";
import { fstatSync, readSync } from "node:fs";
import { inflateSync } from "node:zlib";

import type { Row } from "../../host/ledger.ts";
import { capabilityFailure } from "../../outcomes/capabilities.ts";
import { pyDumpsCompact } from "../landing/forge/executable.ts";
import {
  isDict,
  isList,
  PyInt,
  pyJsonLoads,
  type PyJson,
  type PyObject,
} from "../landing/forge/py-json.ts";
import { deferNow } from "../shared/result.ts";
import type { RankingSidecars } from "./ranking-lines.ts";

const ACTIVE = ".selection-cache.json";
const ARCHIVES = ".archives" + ACTIVE;
// orch_selection_history._cache_version for ordinary ranking_rows (summary format 28).
const VERSION = "8f773eaa4f4d3a80166e94e3c95a0e7b0f298c8b75c087262d33138b7937ea14";
const LIMIT = 32 * 1024 * 1024;
const ANCHOR_BYTES = 4096;
const MAX_AGE_NS = 86_400_000_000_000n;
const UTF8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
const RANKED = new Set([
  "ReviewFindingAdjudicated",
  "capacity",
  "capacity-success",
  "select",
  "review-round",
  "review-cap",
  "escalate",
  "complete",
  "friction",
  "failure",
  "stalled-tick",
  "select-receipt",
  "dispatch-check",
  "revert",
  "quota-sample",
]);
const FIELDS = [
  "event",
  "ts",
  "harness",
  "provider_instance",
  "provider",
  "effective",
  "result",
  "verified",
  "mismatches",
  "missing",
  "field",
  "capability_field",
  "failure_class",
  "executed_model",
  "effort",
  "service_tier",
  "tool_use",
];
const digest = (value: string | Buffer): string => createHash("sha256").update(value).digest("hex");
function integer(value: PyJson | undefined): bigint | undefined {
  if (typeof value === "number") {
    const exact: number = value;
    return BigInt(exact);
  }
  return value instanceof PyInt ? value.value : undefined;
}
const nowNs = (): bigint => BigInt(Date.now()) * 1_000_000n;
const refresh = (): never => deferNow("capability cache refresh needs Python");
const invalid = (): never => deferNow("capability cache structure or fingerprint needs Python");

export function isProbeEvidence(row: Row): boolean {
  return (
    row.event === "dispatch-check" ||
    ((row.event === "failure" || row.event === "friction") && capabilityFailure(row))
  );
}

function signature(row: Row): string {
  return JSON.stringify(
    FIELDS.map((key) => {
      const value = row[key];
      if (value === null || value === undefined) return null;
      if (typeof value === "string" || typeof value === "boolean") return value;
      if (Array.isArray(value)) return value.filter((item: unknown) => typeof item === "string");
      return { unsupported: true };
    }),
  );
}

function decode(data: Buffer): PyJson {
  try {
    return pyJsonLoads(UTF8.decode(data), true, true);
  } catch {
    return invalid();
  }
}

function cachePayload(data: Buffer | undefined, field: string): PyJson | undefined {
  if (data === undefined) return undefined;
  const cache = decode(data);
  if (!isDict(cache)) return invalid();
  if (cache.get("version") !== VERSION) deferNow("unknown capability cache version");
  const archives = cache.get("archives");
  if (archives !== undefined && !isDict(archives)) return invalid();
  const payload = cache.get(field);
  return payload === undefined ? invalid() : payload;
}

function shadowRows(raw: PyJson | undefined): PyJson | undefined {
  if (typeof raw !== "string") return raw;
  const compressed = Buffer.from(raw, "base64");
  if (compressed.toString("base64") !== raw) return invalid();
  try {
    return decode(inflateSync(compressed, { maxOutputLength: LIMIT }));
  } catch {
    return invalid();
  }
}

type SegmentCache = { record: PyObject; evidence: string[]; next: number };
type CapabilityCache = {
  sidecars: RankingSidecars;
  observe: (path: string, row: Row) => void;
  finish: () => void;
};

function segmentCache(record: PyJson | undefined): SegmentCache {
  if (record === undefined) return refresh();
  if (!isDict(record)) return invalid();
  const rows = record.get("rows");
  const count = record.get("line_count");
  const strict = record.get("strict_invalid");
  if (
    !isList(rows) ||
    typeof count !== "number" ||
    count < 0 ||
    (strict !== undefined && typeof strict !== "boolean")
  )
    return invalid();
  const shadow = shadowRows(record.get("shadow_rows"));
  if (
    !isList(shadow) ||
    !shadow.every(
      (pair) =>
        isList(pair) &&
        pair.length === 2 &&
        typeof pair[0] === "number" &&
        pair[0] >= 0 &&
        pair[0] < count &&
        isDict(pair[1]),
    )
  )
    return invalid();
  if (record.get("evidence_digest") !== digest(pyDumpsCompact(rows))) return invalid();

  const evidence: string[] = [];
  for (const item of rows) {
    if (!isDict(item)) return invalid();
    const event = item.get("event");
    if (typeof event !== "string" || !RANKED.has(event)) return invalid();
    if (event !== "dispatch-check" && event !== "friction" && event !== "failure") continue;
    const row: Row = {};
    for (const key of FIELDS) row[key] = item.get(key);
    if (isProbeEvidence(row)) evidence.push(signature(row));
  }
  return { record, evidence, next: 0 };
}

function verifyIdentity(entry: PyObject, fd: number, active: boolean): bigint {
  const stat = fstatSync(fd, { bigint: true });
  const expected = [stat.size, stat.dev, stat.ino, stat.mtimeNs];
  if (active) expected.push(stat.ctimeNs);
  const identity = entry.get("identity");
  if (
    !isList(identity) ||
    identity.length !== expected.length ||
    expected.some((value, index) => integer(identity[index]) !== value)
  )
    return refresh();
  return stat.size;
}

function activeExpiry(entry: PyObject, fd: number, size: bigint): bigint {
  const verified = integer(entry.get("verified_at_ns"));
  const last = integer(entry.get("read_at_ns"));
  const reads = entry.get("reads_since_verification");
  if (
    verified === undefined ||
    last === undefined ||
    verified > last ||
    last > nowNs() ||
    typeof reads !== "number" ||
    reads < 0 ||
    reads >= 31 ||
    integer(entry.get("offset")) !== size
  )
    return refresh();
  const length = Math.min(ANCHOR_BYTES, Number(size));
  const bytes = Buffer.alloc(2 * length);
  if (
    readSync(fd, bytes, 0, length, 0) !== length ||
    readSync(fd, bytes, length, length, Number(size) - length) !== length ||
    entry.get("anchor") !== digest(bytes)
  )
    return refresh();
  return verified + MAX_AGE_NS;
}

/** A cache hit can justify a read-only replay only when it agrees with the stable source rows. */
export function capabilityCache(fresh: boolean): CapabilityCache {
  const entries = new Map<string, SegmentCache>();
  let expiry: bigint | undefined;
  const sidecars: RankingSidecars = {
    names: [ACTIVE, ARCHIVES],
    prepare(real, segments, read) {
      const active = cachePayload(read(ACTIVE, LIMIT), "active");
      const archived = cachePayload(read(ARCHIVES, LIMIT), "archives");
      if (active === undefined && archived === undefined) {
        if (fresh && segments.length > 0) refresh();
        return undefined;
      }
      const archives = archived === undefined ? new Map<string, PyJson>() : archived;
      if (!isDict(archives)) return invalid();
      const hasTail = segments.includes("");
      if (archives.size !== segments.length - Number(hasTail)) return refresh();
      if (!hasTail && (active === undefined ? archives.size > 0 : active !== null))
        return refresh();
      for (const suffix of segments) {
        const path = real + suffix;
        entries.set(path, segmentCache(suffix === "" ? active : archives.get(path)));
      }
      return (suffix, fd) => {
        const entry = entries.get(real + suffix)?.record ?? invalid();
        const size = verifyIdentity(entry, fd, suffix === "");
        if (suffix === "") expiry = activeExpiry(entry, fd, size);
      };
    },
  };
  return {
    sidecars,
    observe(path: string, row: Row): void {
      const entry = entries.get(path);
      if (entry === undefined) return;
      if (entry.evidence[entry.next] !== signature(row)) invalid();
      entry.next++;
    },
    finish(): void {
      if (expiry !== undefined && nowNs() + 999_999n > expiry) refresh();
      for (const entry of entries.values()) if (entry.next !== entry.evidence.length) invalid();
    },
  };
}
