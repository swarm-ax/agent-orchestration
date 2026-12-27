// A read-only state-store snapshot taken through validated descriptors. SQLite reads it in memory,
// so it opens, creates and writes no -wal or -shm and never waits on a FIFO or takes a lock.
import { Buffer } from "node:buffer";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import type { BigIntStats } from "node:fs";
import { basename } from "node:path";

import { guardedPath } from "./handle-guard.ts";
import { openStateImage, type StateReader } from "./store.ts";

/** The most bytes a snapshot reads from the main file, from the WAL, or builds as the image. */
const maxBytes = 128 * 1024 * 1024;
type Opened = { readonly fd: number; readonly stat: BigIntStats };

const regular = (stat: BigIntStats) =>
  stat.isFile() && stat.nlink === 1n && stat.size <= BigInt(maxBytes);
const sameEntry = (a: BigIntStats | undefined, b: BigIntStats | undefined) =>
  a?.dev === b?.dev && a?.ino === b?.ino;
export const stamp = (stat: BigIntStats): string =>
  `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
const entry = (path: string) => lstatSync(path, { bigint: true, throwIfNoEntry: false });
export class SnapshotChanged extends Error {}
const changed = () =>
  new SnapshotChanged("the state store changed during the read; rerun review-pack");

// The entry and the descriptor that is read are one regular file with a single link: no symlink,
// hard link, FIFO, socket, device or directory, and the open neither follows nor blocks.
function openEntry(path: string): Opened | undefined {
  const before = entry(path);
  if (before === undefined) return undefined;
  const refused = new Error(
    `${basename(path)} is not a regular file with one link and at most 128 MiB`,
  );
  if (!regular(before)) throw refused;
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  const stat = fstatSync(fd, { bigint: true });
  if (regular(stat) && sameEntry(stat, before)) return { fd, stat };
  closeSync(fd);
  throw refused;
}

// Exactly `length` bytes from the start: a file that ends sooner (a checkpoint truncated it after
// its descriptor was checked) voids the read.
function readAll(opened: Opened | undefined, length = Number(opened?.stat.size ?? 0)): Buffer {
  const bytes = Buffer.alloc(length);
  let done = 0;
  while (done < length) {
    const read = opened === undefined ? 0 : readSync(opened.fd, bytes, done, length - done, done);
    if (read === 0) throw changed();
    done += read;
  }
  return bytes;
}

// WAL checksums sum pairs of 32-bit words, big-endian when the header's magic ends in 3.
function checksum(wal: Buffer, at: number, length: number, seed: readonly number[], big: boolean) {
  let [first = 0, second = 0] = seed;
  for (let word = at; word < at + length; word += 8) {
    first = (first + (big ? wal.readUInt32BE(word) : wal.readUInt32LE(word)) + second) >>> 0;
    second =
      (second + (big ? wal.readUInt32BE(word + 4) : wal.readUInt32LE(word + 4)) + first) >>> 0;
  }
  return [first, second];
}

const words = ([first = 0, second = 0]: readonly number[]) => {
  const bytes = Buffer.alloc(8);
  bytes.writeUInt32BE(first, 0);
  bytes.writeUInt32BE(second, 4);
  return bytes;
};

/**
 * The WAL's committed frames as SQLite's WAL recovery (walIndexRecover) reads them: a frame counts
 * while its salts match the header, its page number is not 0 and its checksum continues the chain,
 * and a commit frame (a non-zero page count) commits the frames up to it. Each page keeps its last
 * committed frame.
 */
function committedFrames(wal: Buffer) {
  const committed = new Map<number, number>();
  const magic = wal.length > 32 ? wal.readUInt32BE(0) : 0;
  const big = magic === 0x377f0683;
  if (!big && magic !== 0x377f0682) return { committed, size: 0, pages: 0 };
  const size = wal.readUInt32BE(8);
  let sum = checksum(wal, 0, 24, [0, 0], big);
  const valid = size >= 512 && size <= 65536 && Number.isInteger(Math.log2(size));
  if (!valid || !wal.subarray(24, 32).equals(words(sum))) return { committed, size, pages: 0 };
  if (wal.readUInt32BE(4) !== 3007000) throw new Error("the WAL has an unknown format version");
  const pending = new Map<number, number>();
  let pages = 0;
  for (let at = 32; at + 24 + size <= wal.length; at += 24 + size) {
    sum = checksum(wal, at + 24, size, checksum(wal, at, 8, sum, big), big);
    const salted = wal.subarray(at + 8, at + 16).equals(wal.subarray(16, 24));
    const chained = wal.subarray(at + 16, at + 24).equals(words(sum));
    if (!salted || wal.readUInt32BE(at) === 0 || !chained) break;
    pending.set(wal.readUInt32BE(at), at);
    if (wal.readUInt32BE(at + 4) === 0) continue;
    pages = wal.readUInt32BE(at + 4);
    pending.forEach((frame, page) => committed.set(page, frame));
    pending.clear();
  }
  return { committed, size, pages };
}

/**
 * The main file with every page that the WAL commits replaced by its last committed frame. The
 * image ends at the last page either one holds: SQLite reads any page after it as zeros.
 */
function replay(main: Buffer, wal: Buffer): Buffer {
  const { committed, size, pages } = committedFrames(wal);
  if (committed.size === 0) return main;
  const pageSize = main.readUInt16BE(16) === 1 ? 65536 : main.readUInt16BE(16);
  let last = Math.ceil(main.length / size);
  for (const page of committed.keys()) if (page <= pages) last = Math.max(last, page);
  const length = Math.min(pages, last) * size;
  if (pageSize !== size || length > maxBytes)
    throw new Error("the WAL does not match the state store or exceeds 128 MiB");
  const image = Buffer.alloc(length);
  main.copy(image, 0, 0, Math.min(main.length, length));
  committed.forEach((frame, page) => {
    if (page <= pages) wal.copy(image, (page - 1) * size, frame + 24, frame + 24 + size);
  });
  return image;
}

/** Opens the state store at the real path `path` as an in-memory snapshot of its last commit. */
export function openStateSnapshot(raw: string): StateReader {
  return openStateImage(readSnapshotImage(raw));
}
export function readSnapshotImage(raw: string): Buffer {
  const path = guardedPath(raw);
  const main = openEntry(path);
  if (main === undefined) throw new Error(`${basename(path)} does not exist`);
  let wal: Opened | undefined;
  try {
    wal = openEntry(`${path}-wal`);
    // The WAL header, the main file, the whole WAL, then the WAL header again. A commit, checkpoint,
    // WAL reset or truncation, close or swap during the reads changes a descriptor's size or
    // timestamps, the WAL header or an entry, and voids them.
    const header = readAll(wal, Math.min(32, Number(wal?.stat.size ?? 0)));
    const image = readAll(main);
    const log = readAll(wal);
    const again = readAll(wal, header.length);
    const same = (opened: Opened | undefined) =>
      opened === undefined || stamp(fstatSync(opened.fd, { bigint: true })) === stamp(opened.stat);
    if (
      !same(main) ||
      !same(wal) ||
      !sameEntry(entry(path), main.stat) ||
      !sameEntry(entry(`${path}-wal`), wal?.stat) ||
      !header.equals(log.subarray(0, header.length)) ||
      !header.equals(again)
    )
      throw changed();
    // WAL mode sets header bytes 18-19 to 2; the in-memory image reads as a rollback-journal file.
    if (image[18] !== 2 || image[19] !== 2) throw new Error("State reader requires WAL mode");
    const database = replay(image, log);
    // SQLite refuses a page 1 (perhaps from the WAL) whose read format is above 2.
    if (Number(database[19]) > 2) throw new Error("the state store has an unknown file format");
    database[18] = 1;
    database[19] = 1;
    return database;
  } finally {
    closeSync(main.fd);
    if (wal !== undefined) closeSync(wal.fd);
  }
}
// A committed change to a protected page makes the immutable schema insufficient.
function touchesSchema(
  fd: number,
  bytes: number,
  header: Buffer,
  protectedPages: Set<number>,
): boolean {
  const magic = header.readUInt32BE(0);
  const big = magic === 0x377f0683;
  const size = header.readUInt32BE(8);
  let sum = checksum(header, 0, 24, [0, 0], big);
  if (
    (!big && magic !== 0x377f0682) ||
    header.readUInt32BE(4) !== 3007000 ||
    size < 512 ||
    size > 65536 ||
    !Number.isInteger(Math.log2(size)) ||
    !header.subarray(24).equals(words(sum))
  )
    return true;
  const frame = Buffer.alloc(size + 24);
  let touched = false;
  for (let at = 32; at + frame.length <= bytes; at += frame.length) {
    if (readSync(fd, frame, 0, frame.length, at) !== frame.length) throw changed();
    const page = frame.readUInt32BE(0);
    sum = checksum(frame, 24, size, checksum(frame, 0, 8, sum, big), big);
    if (
      !page ||
      !frame.subarray(8, 16).equals(header.subarray(16, 24)) ||
      !frame.subarray(16, 24).equals(words(sum))
    )
      break;
    if (protectedPages.has(page)) touched = true;
    if (touched && frame.readUInt32BE(4) !== 0) return true;
  }
  return false;
}
export function scanCommittedWalPages(
  raw: string,
  protectedPages: () => Set<number> | "future" | "foreign",
): "future" | "foreign" | "large-wal-schema-change" | "v4-wal" | "retry" {
  const path = guardedPath(raw) + "-wal";
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const stat = fstatSync(fd, { bigint: true });
    if (!stat.isFile() || stat.nlink !== 1n) return "foreign";
    const wal = { stat, fd };
    const header = readAll(wal, 32);
    const pages = protectedPages();
    if (typeof pages === "string") return pages;
    const unsafe = touchesSchema(fd, Number(stat.size), header, pages);
    if (!header.equals(readAll(wal, 32))) return "retry";
    return unsafe ? "large-wal-schema-change" : "v4-wal";
  } finally {
    closeSync(fd);
  }
}
