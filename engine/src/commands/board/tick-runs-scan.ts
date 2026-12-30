import { Buffer, isUtf8 } from "node:buffer";
import { readSync } from "node:fs";

import {
  loadArchiveReduced,
  type ReducedArchiveResult,
  type ReducedArchiveSpec,
} from "../../host/ledger-cache.ts";
import { PROVIDER_ID } from "../../host/text.ts";
import { JsonDecodeError } from "../landing/forge/errors.ts";
import { isDict, pyJsonLoads } from "../landing/forge/py-json.ts";
import { BRACKETS } from "../ledger/reader.ts";
import { Defer } from "../review/report-text.ts";
import { deferNow } from "../selection/types.ts";

const CHUNK_BYTES = 256 * 1024;
const SERVICE_TIER = Buffer.from("service_tier");
const ESC_U = Buffer.from("\\u");
const STANDARD = new Set(["default", "standard", "auto"]);
const MAX_STD_PAIRS = 50_000;
const MAX_FAST_ROWS = 10_000;

export type Row = Record<string, unknown>;
type FastEntry = {
  tier_thread: string;
  service_tier: string;
  source: string | undefined;
  provider: string | undefined;
  provider_driver: string | undefined;
  model: string | undefined;
  requested_model: string | undefined;
};
export type TierSummary = { stdPairs: [string, string][]; fastRows: FastEntry[] };

const errCode = (e: unknown): string | undefined =>
  typeof e === "object" && e !== null && "code" in e && typeof e.code === "string"
    ? e.code
    : undefined;
const isObj = (v: unknown): v is Row => typeof v === "object" && v !== null && !Array.isArray(v);
const optStr = (v: unknown): string | undefined => (typeof v === "string" ? v : undefined);
const validOptStr = (v: unknown): boolean => v === undefined || typeof v === "string";
const advanceByte = (b: Buffer, needle: number, at: number, from: number): number =>
  at >= 0 && at < from ? b.indexOf(needle, from) : at;
const advanceBuf = (b: Buffer, needle: Buffer, at: number, from: number): number =>
  at >= 0 && at < from ? b.indexOf(needle, from) : at;

function countOpening(
  block: Buffer,
  byte: number,
  at: number,
  from: number,
  to: number,
  left: number,
): { at: number; count: number } {
  let pos = advanceByte(block, byte, at, from);
  let count = 0;
  while (pos >= 0 && pos < to && count < left) {
    count++;
    pos = block.indexOf(byte, pos + 1);
  }
  return { at: pos, count };
}

function pyRowOf(text: string): Row | undefined {
  try {
    const value = pyJsonLoads(text);
    return isDict(value) ? Object.fromEntries(value) : undefined;
  } catch (error) {
    if (error instanceof JsonDecodeError) return undefined;
    if (error instanceof Defer) return deferNow(error.message);
    throw error;
  }
}

function rowOf(text: string, nested: boolean): Row | null | undefined {
  if (!nested)
    try {
      return JSON.parse(text) as Row | null;
    } catch {
      return pyRowOf(text);
    }
  return pyRowOf(text);
}

function scanBlock(block: Buffer, onUsage: (row: Row, thread: string, tier: string) => void): void {
  let atSt = block.indexOf(SERVICE_TIER);
  let atU = block.indexOf(ESC_U);
  let atBrace = block.indexOf(0x7b);
  let atBracket = block.indexOf(0x5b);
  for (let from = 0; from < block.length;) {
    const nl = block.indexOf(0x0a, from);
    const to = nl < 0 ? block.length : nl;
    atSt = advanceBuf(block, SERVICE_TIER, atSt, from);
    atU = advanceBuf(block, ESC_U, atU, from);
    let nested = false;
    if (to - from >= BRACKETS) {
      const braces = countOpening(block, 0x7b, atBrace, from, to, BRACKETS);
      atBrace = braces.at;
      const brackets = countOpening(block, 0x5b, atBracket, from, to, BRACKETS - braces.count);
      atBracket = brackets.at;
      nested = braces.count + brackets.count >= BRACKETS;
    }
    if (nested || (atSt >= 0 && atSt < to) || (atU >= 0 && atU < to)) {
      const row = rowOf(block.toString("utf8", from, to), nested);
      if (
        isObj(row) &&
        row.event === "usage" &&
        typeof row.tier_thread === "string" &&
        typeof row.service_tier === "string" &&
        row.service_tier !== ""
      )
        onUsage(row, row.tier_thread, row.service_tier);
    }
    from = to + 1;
  }
}

export function scanTierFd(
  fd: number,
  onUsage: (row: Row, thread: string, tier: string) => void,
): void {
  let buffer = Buffer.allocUnsafe(CHUNK_BYTES);
  let held = 0;
  let offset = 0;
  for (let read = 1; read > 0;) {
    try {
      read = readSync(fd, buffer, held, buffer.length - held, offset);
    } catch (error) {
      if (errCode(error) !== undefined) deferNow("ledger unreadable");
      throw error;
    }
    // Python opens ledger segments in universal-newline mode. Treat CR as LF; a CRLF
    // produces an extra empty line, which the JSONL decoder ignores.
    const fresh = buffer.subarray(held, held + read);
    for (let i = fresh.indexOf(0x0d); i >= 0; i = fresh.indexOf(0x0d, i + 1)) fresh[i] = 0x0a;
    offset += read;
    const end = held + read;
    const cut = read === 0 ? end : buffer.subarray(0, end).lastIndexOf(0x0a) + 1;
    if (cut > 0) {
      const block = buffer.subarray(0, cut);
      if (!isUtf8(block)) deferNow("the ledger is not UTF-8");
      scanBlock(block, onUsage);
      buffer.copyWithin(0, cut, end);
    }
    held = end - cut;
    if (held === buffer.length) {
      const grown = Buffer.allocUnsafe(2 * held);
      buffer.copy(grown);
      buffer = grown;
    }
  }
}

const makeFastEntry = (row: Row, thread: string, tier: string): FastEntry => ({
  tier_thread: thread,
  service_tier: tier,
  source: optStr(row.source),
  provider: optStr(row.provider),
  provider_driver: optStr(row.provider_driver),
  model: optStr(row.model),
  requested_model: optStr(row.requested_model),
});

function reduceTierArchive(fd: number): TierSummary {
  const stdSeen = new Set<string>();
  const stdPairs: [string, string][] = [];
  const fastSeen = new Set<string>();
  const fastRows: FastEntry[] = [];
  scanTierFd(fd, (row, thread, tier) => {
    if (STANDARD.has(tier)) {
      if (typeof row.provider === "string" && PROVIDER_ID.test(row.provider)) {
        const key = `${thread}\0${row.provider}`;
        if (!stdSeen.has(key)) {
          stdSeen.add(key);
          stdPairs.push([thread, row.provider]);
        }
      }
      return;
    }
    const entry = makeFastEntry(row, thread, tier);
    const key = JSON.stringify(entry);
    if (!fastSeen.has(key)) {
      fastSeen.add(key);
      fastRows.push(entry);
    }
  });
  return { stdPairs, fastRows };
}

function parseTierSummary(value: unknown): TierSummary | undefined {
  if (!isObj(value) || !Array.isArray(value.stdPairs) || !Array.isArray(value.fastRows))
    return undefined;
  const rawPairs: unknown[] = value.stdPairs;
  const stdPairs: [string, string][] = [];
  for (const item of rawPairs) {
    if (
      !Array.isArray(item) ||
      item.length !== 2 ||
      typeof item[0] !== "string" ||
      typeof item[1] !== "string" ||
      !PROVIDER_ID.test(item[1])
    )
      return undefined;
    stdPairs.push([item[0], item[1]]);
  }
  const rawFast: unknown[] = value.fastRows;
  const fastRows: FastEntry[] = [];
  for (const item of rawFast) {
    if (
      !isObj(item) ||
      typeof item.tier_thread !== "string" ||
      typeof item.service_tier !== "string" ||
      item.service_tier === "" ||
      ![item.source, item.provider, item.provider_driver, item.model, item.requested_model].every(
        validOptStr,
      )
    )
      return undefined;
    fastRows.push(makeFastEntry(item, item.tier_thread, item.service_tier));
  }
  return { stdPairs, fastRows };
}

const TIER_SPEC: ReducedArchiveSpec<TierSummary> = {
  id: "tick-tier-runs",
  version: 1,
  reduce: reduceTierArchive,
  parse: parseTierSummary,
  canPersist: (s) => s.stdPairs.length <= MAX_STD_PAIRS && s.fastRows.length <= MAX_FAST_ROWS,
};

export function loadTierArchive(
  archive: string,
  env: Readonly<Record<string, string | undefined>> | undefined,
  nowNs: (() => bigint) | undefined,
): ReducedArchiveResult<TierSummary> {
  try {
    return loadArchiveReduced(archive, TIER_SPEC, env, nowNs === undefined ? {} : { nowNs });
  } catch (error) {
    const code = errCode(error);
    if (code === "ENOENT") deferNow("ledger archive is gone");
    if (code !== undefined) deferNow("ledger unreadable");
    if (error instanceof Error && error.message === "ledger segment is not a plain file")
      deferNow(error.message);
    throw error;
  }
}
