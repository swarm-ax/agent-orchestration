import { closeSync, fstatSync, lstatSync, readSync, type BigIntStats } from "node:fs";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import {
  ARCHIVE,
  linesOf,
  located,
  openSegment,
  suffixesOf,
  type LedgerLine,
  type ReadRequest,
} from "./reader.ts";
import { MAX_INDEX_BYTES, publishedRollup } from "./rotate-segment.ts";

type Fail = NonNullable<ReadRequest["fail"]>;
export type RankingSidecars = {
  names: readonly string[];
  prepare: (
    real: string,
    segments: readonly string[],
    read: (suffix: string, limit: number) => Buffer | undefined,
  ) => ((suffix: string, fd: number) => void) | undefined;
};
type Request = {
  fail: Fail;
  checkLayout: (suffixes: readonly string[]) => void;
  onUnlisted?: (real: string) => void;
  sidecars?: RankingSidecars;
  afterRead?: () => void;
};
type SegmentState = { revision: string; size: number };
const nonAscii = pythonRegex(String.raw`[^\x00-\x7f]`);
const changed = (): never => deferNow("ledger changed while reading evidence");
const revision = (s: BigIntStats): string =>
  `${s.dev}:${s.ino}:${s.size}:${s.mtimeNs}:${s.ctimeNs}:${s.mode}`;

function statUnlisted(real: string, suffix: string, fail: Fail): SegmentState | undefined {
  let info: BigIntStats | undefined;
  try {
    info = lstatSync(real + suffix, { bigint: true, throwIfNoEntry: false });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "EACCES" || code === "EPERM") return undefined;
    throw error;
  }
  if (!info) return undefined;
  if (info.isDirectory()) return fail("access", "ledger segment is not a plain file");
  if (!info.isFile()) deferNow("unsafe ledger segment");
  return { revision: revision(info), size: Number(info.size) };
}

function checkUnlistedStructure(real: string, fail: Fail): void {
  const active = statUnlisted(real, "", fail);
  const index = statUnlisted(real, ".rollup", fail);
  if (index !== undefined) {
    const published = readIndex(real, index, fail);
    if (published.through) {
      const bundle = ".rollup-" + published.through;
      const bState = statUnlisted(real, bundle, fail);
      if (!bState) return fail("access", "published ledger rollup is missing");
      const data = published.data;
      if (data !== undefined && (!Array.isArray(data) || data[2] !== bState.size))
        deferNow("ledger rollup size does not match its index");
      closeSync(openVersion(real + bundle, bState, fail));
    }
  }
  if (active !== undefined) closeSync(openVersion(real, active, fail));
}

function inventory(real: string, request: Request): Map<string, SegmentState> {
  const suffixes = suffixesOf(real, (kind, reason, cause) => {
    if (cause === "permission" && request.onUnlisted !== undefined) {
      request.onUnlisted(real);
      checkUnlistedStructure(real, request.fail);
    }
    return request.fail(kind, reason, cause);
  });
  request.checkLayout(suffixes);
  const files = new Map<string, SegmentState>();
  for (const suffix of ["", ...suffixes]) {
    const sidecar = request.sidecars?.names.includes(suffix) === true;
    if (suffix && !sidecar && !ARCHIVE.test(suffix) && !suffix.startsWith(".rollup")) continue;
    let info: BigIntStats | undefined;
    try {
      info = lstatSync(real + suffix, { bigint: true, throwIfNoEntry: false });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== "EACCES" && code !== "EPERM") throw error;
      return request.fail("access", "ledger unreadable", "permission");
    }
    if (!info) {
      if (suffix) changed();
      continue;
    }
    if (!info.isFile()) {
      if (info.isDirectory() && !sidecar)
        return request.fail("access", "ledger segment is not a plain file");
      deferNow("unsafe ledger segment");
    }
    files.set(suffix, { revision: revision(info), size: Number(info.size) });
  }
  return files;
}

function openVersion(path: string, expected: SegmentState, fail: Fail): number {
  const { fd } = openSegment(path, fail) ?? changed();
  try {
    if (revision(fstatSync(fd, { bigint: true })) !== expected.revision) changed();
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}

function readIndex(
  real: string,
  expected: SegmentState,
  fail: Fail,
): NonNullable<ReturnType<typeof publishedRollup>> {
  const fd = openVersion(real + ".rollup", expected, fail);
  try {
    const { size } = expected;
    if (size > MAX_INDEX_BYTES) deferNow("ledger rollup index exceeds the read bound");
    const bytes = Buffer.alloc(size + 1);
    if (readSync(fd, bytes, 0, bytes.length, null) !== size) changed();
    const raw = bytes.toString("latin1", 0, size);
    if (nonAscii.test(raw)) return fail("encoding", "non-ASCII ledger rollup");
    return publishedRollup(raw) ?? fail("access", "invalid ledger rollup index");
  } finally {
    closeSync(fd);
  }
}

function projection(real: string, files: Map<string, SegmentState>, fail: Fail): string[] {
  const index = files.get(".rollup");
  const published = index === undefined ? undefined : readIndex(real, index, fail);
  const through = published?.through ?? "";
  const bundle = ".rollup-" + through;
  const selected: string[] = [];
  for (const suffix of files.keys()) {
    if (suffix.startsWith(".rollup") && suffix !== ".rollup" && (!through || suffix !== bundle))
      deferNow("unpublished ledger rollup");
    if (ARCHIVE.test(suffix) && suffix.slice(-16) > through) selected.push(suffix);
  }
  selected.sort();
  if (through) {
    const info = files.get(bundle);
    if (!info) return fail("access", "published ledger rollup is missing");
    const data = published?.data;
    if (data !== undefined && (!Array.isArray(data) || data[2] !== info.size))
      deferNow("ledger rollup size does not match its index");
    selected.unshift(bundle);
  }
  if (files.has("")) selected.push("");
  return selected;
}

// Consume the full iterator before publishing a result. Compare generations as well as names:
// rotation can replace an archive or republish an index under the same name.
export function* rankingLines(path: string, request: Request): Generator<LedgerLine> {
  const { fail } = request;
  const real = located(path, fail);
  if (real === undefined) return;
  const files = inventory(real, request);
  const selected = projection(real, files, fail);
  const sidecars = request.sidecars;
  const inspect = sidecars?.prepare(real, selected, (suffix, limit) => {
    const state = files.get(suffix);
    if (state === undefined || !sidecars.names.includes(suffix)) return undefined;
    if (state.size > limit) deferNow("ledger cache exceeds the read bound");
    const fd = openVersion(real + suffix, state, fail);
    try {
      const bytes = Buffer.alloc(state.size + 1);
      if (readSync(fd, bytes, 0, bytes.length, null) !== state.size) changed();
      return bytes.subarray(0, state.size);
    } finally {
      closeSync(fd);
    }
  });
  const seen = { pos: 0 };
  for (const suffix of selected) {
    const fd = openVersion(real + suffix, files.get(suffix) ?? changed(), fail);
    try {
      inspect?.(suffix, fd);
      yield* linesOf(fd, real + suffix, { fail, universal: true, maxLine: 8 * 1024 * 1024 }, seen);
    } finally {
      closeSync(fd);
    }
  }
  request.afterRead?.();
  if (located(path, fail) !== real) changed();
  const after = inventory(real, request);
  if (after.size !== files.size) changed();
  for (const suffix of files.keys())
    if (after.get(suffix)?.revision !== files.get(suffix)?.revision) changed();
}
