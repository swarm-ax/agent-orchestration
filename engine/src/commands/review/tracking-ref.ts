// Reads a ref as `git rev-parse` does, by file reads alone, so that it can run under the writer locks.
// It follows Git's files backend step by step. Names and contents are bytes, held as Latin-1 text.
import { Buffer, isUtf8 } from "node:buffer";
import * as fs from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../../parity/regex.ts";
import { deferNow } from "../shared/result.ts";
import { gitDirs, malformedRef } from "./git-watch.ts";
import { createReadJournal } from "./read-journal.ts";

// `SYMREF_MAXDEPTH`: the refs Git reads, the first one included.
const MAX_REFS = 5;
const NEWLINE = 10;
const PEELED = 94;
const HEADER = "# pack-refs with: ";
const REPLACE = "refs/replace/";
const HEX = pythonRegex(String.raw`^[0-9a-fA-F]+\Z`);
const SPACE = pythonRegex(String.raw`^[ \t\r]\Z`);
const TIP = pythonRegex(String.raw`^([0-9a-fA-F]+)(?:[\x00 \t\r\n]|\Z)`);
const SYMBOLIC = pythonRegex(
  String.raw`^ref:[ \t\r\n]*([^\x00-\x20\x7f~^:?*\[\\]+)(?:\x00|[ \t\r\n]*\Z)`,
);
const LINK = pythonRegex(String.raw`^refs/[^\x00-\x20\x7f~^:?*\[\\]+\Z`);
/** The refs each worktree has for itself. */
const OWN = pythonRegex(String.raw`^(?:[A-Z_-]+\Z|refs/(?:worktree|bisect|rewritten)/)`);
const MAIN = pythonRegex(String.raw`^main-worktree/`);
const SHA256 = pythonRegex(String.raw`(?:^|[\]\n])[ \t]*objectformat[ \t]*=[ \t]*"?sha256`, "i");
const REFTABLE = pythonRegex(String.raw`(?:^|[\]\n])[ \t]*refstorage[ \t]*=[ \t]*"?reftable`, "i");
const unsupported = (): never => deferNow("unsupported or changed Git checkout");

/** A missing file, a dangling link included, is absent; any other failure is thrown. */
function present<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

function readFile(path: Buffer | string): Buffer {
  // Opening a pipe would wait for its writer.
  return fs.statSync(path).isFile() ? fs.readFileSync(path) : unsupported();
}

/** The loose file of a ref, or undefined where Git reads the packed refs. */
function looseRef(dir: string, name: string): string | undefined {
  const bytes = Buffer.concat([Buffer.from(dir + "/"), Buffer.from(name, "latin1")]);
  // The compiled engine opens no path of bytes: there, a name that is not UTF-8 throws.
  const path = isUtf8(bytes) ? bytes.toString() : bytes;
  const own = present(() => fs.lstatSync(path));
  if (own === undefined || own.isDirectory()) return undefined;
  if (own.isSymbolicLink()) {
    const link = fs.readlinkSync(path, { encoding: "buffer" }).toString("latin1");
    if (LINK.test(link) && !malformedRef(link)) return "ref: " + link;
  }
  return readFile(path).toString("latin1");
}

const recordName = (bytes: Buffer, at: number, hex: number): string =>
  bytes.toString("latin1", at + hex + 1, bytes.indexOf(NEWLINE, at + hex + 1));
const startsRecord = (bytes: Buffer, at: number): boolean =>
  bytes[at - 1] === NEWLINE && bytes[at] !== PEELED;

/** The end of a record: its line and the peeled value that may follow it. */
function recordEnd(bytes: Buffer, at: number): number {
  const end = bytes.indexOf(NEWLINE, at) + 1;
  return bytes[end] === PEELED ? bytes.indexOf(NEWLINE, end) + 1 : end;
}

/** Git sorts the records of a file that does not claim an order. */
function sortRecords(bytes: Buffer, hex: number): Buffer {
  const records: { readonly name: string; readonly bytes: Buffer }[] = [];
  for (let at = 0; at < bytes.length;) {
    if (bytes.indexOf(NEWLINE, at) - at < hex + 2) unsupported();
    const end = recordEnd(bytes, at);
    records.push({ name: recordName(bytes, at, hex), bytes: bytes.subarray(at, end) });
    at = end;
  }
  records.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return Buffer.concat(records.map((record) => record.bytes));
}

/** Where Git's search by halves ends: the record of `name`, or the one after it. */
function findRecord(bytes: Buffer, hex: number, name: string): number {
  let [low, high] = [0, bytes.length];
  while (low !== high) {
    const middle = low + Math.floor((high - low) / 2);
    let at = middle;
    while (at > low && !startsRecord(bytes, at)) at--;
    const found = recordName(bytes, at, hex);
    if (found === name) return at;
    if (found > name) high = at;
    else for (low = middle + 1; low < high && !startsRecord(bytes, low);) low++;
  }
  return low;
}

/** The value of `name` in the packed refs. A file that stops Git is refused, whatever it has. */
function packedRef(file: Buffer, hex: number, name: string): string | undefined {
  let [bytes, sorted] = [file, false];
  if (file.toString("latin1", 0, 1) === "#") {
    const end = file.indexOf(NEWLINE);
    const header = file.toString("latin1", 0, Math.max(end, 0));
    if (!header.startsWith(HEADER)) unsupported();
    sorted = header.slice(HEADER.length).split(" ").includes("sorted");
    bytes = file.subarray(end + 1);
  }
  if (bytes.length === 0) return undefined;
  let last = bytes.length - 1;
  while (last > 0 && !startsRecord(bytes, last)) last--;
  if (bytes[bytes.length - 1] !== NEWLINE || bytes.length - last < hex + 2) unsupported();
  if (!sorted) bytes = sortRecords(bytes, hex);
  const id = (at: number): string => {
    const text = bytes.toString("latin1", at, at + hex);
    return HEX.test(text) ? text.toLowerCase() : unsupported();
  };
  // Git lists the replacement refs before it reads any object, up to the first other ref.
  for (let at = findRecord(bytes, hex, REPLACE); at < bytes.length;) {
    const listed = recordName(bytes, at, hex);
    const spaced = SPACE.test(bytes.toString("latin1", at + hex, at + hex + 1));
    id(at);
    if (!spaced || !listed.startsWith("refs/") || malformedRef(listed)) unsupported();
    if (!listed.startsWith(REPLACE)) break;
    at = recordEnd(bytes, at);
  }
  const at = findRecord(bytes, hex, name);
  return at < bytes.length && recordName(bytes, at, hex) === name ? id(at) : undefined;
}

/** The value of the ref, if any. Whether the object exists is left to Git. */
export function trackingRef(root: string, ref: string): string | undefined {
  const [gitDir, common] = gitDirs(createReadJournal(), fs.realpathSync.native(root));
  const config = readFile(join(common, "config")).toString("latin1");
  if (REFTABLE.test(config)) unsupported();
  const hex = SHA256.test(config) ? 64 : 40;
  let name = Buffer.from(ref).toString("latin1");
  let loose: string | undefined;
  let tip: string | undefined;
  for (let read = 0; tip === undefined; read++) {
    if (read === MAX_REFS || malformedRef(name)) unsupported();
    loose = looseRef(OWN.test(name) ? gitDir : common, name.replace(MAIN, ""));
    if (loose === undefined) break;
    const id = TIP.exec(loose)?.[1];
    if (id?.length === hex) tip = id.toLowerCase();
    else name = SYMBOLIC.exec(loose)?.[1] ?? unsupported();
  }
  const packed = present(() => readFile(join(common, "packed-refs")));
  const value = packed === undefined ? undefined : packedRef(packed, hex, name);
  return tip ?? value;
}
