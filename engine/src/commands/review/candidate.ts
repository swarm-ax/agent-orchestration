// Binds a staged candidate tree to HEAD, matching bind_staged and _manifest (committed=False) in
// orch_review_candidate.py. The digest hashes each changed path, its mode and its blob from one
// diff-tree and one cat-file batch, read as bytes with Python's bytes.split() and int() rules.
import { createHash } from "node:crypto";
import type { Hash } from "node:crypto";

import { pythonRegex } from "../../parity/regex.ts";
import type { Row } from "./projection.ts";
import { isCommitSha, reviewCommit } from "./refs.ts";
import type { Git } from "./refs.ts";
import { need, PythonRaises } from "./values.ts";

const STALE = "record a committed review with a new --run-id and --head COMMIT_SHA";
const STAGE = "stage the reviewed tree and rerun review-round with its git write-tree SHA";
const RESTORE = "restore the reviewed tree and blobs and rerun review-round";
// Deletions use the zero object ID. Gitlinks name commits outside this object store.
const UNREAD = new Set(["000000", "160000"]);
// Python int() on ASCII bytes: an optional sign, then digits with single underscores between them.
const SIZE = pythonRegex(String.raw`\A[+-]?[0-9]+(?:_[0-9]+)*\Z`);
const NUL = Buffer.from([0]);
const NEWLINE = Buffer.from([10]);

class Unreadable extends Error {}
interface Entry {
  readonly path: Buffer;
  readonly mode: Buffer;
  readonly oid: Buffer;
}

const SPACES = new Set([9, 10, 11, 12, 13, 32]);

/** bytes.split(): tokens between runs of ASCII whitespace. */
function tokens(bytes: Buffer): Buffer[] {
  const found: Buffer[] = [];
  let start = -1;
  for (let at = 0; at <= bytes.length; at++) {
    const space = at === bytes.length || SPACES.has(bytes[at] ?? 0);
    if (space && start >= 0) found.push(bytes.subarray(start, at));
    if (space) start = -1;
    else if (start < 0) start = at;
  }
  return found;
}

/** bytes.split(sep) for one byte: an empty input is one empty field. */
function fields(bytes: Buffer, separator: number): Buffer[] {
  const found: Buffer[] = [];
  let start = 0;
  for (let at = bytes.indexOf(separator); at >= 0; at = bytes.indexOf(separator, start)) {
    found.push(bytes.subarray(start, at));
    start = at + 1;
  }
  found.push(bytes.subarray(start));
  return found;
}

/** The changed paths of `diff-tree -z` output, with each new mode and object ID. */
function changes(raw: Buffer): Entry[] {
  const body = raw.length > 0 && raw[raw.length - 1] === 0 ? raw.subarray(0, -1) : raw;
  const parts = raw.length === 0 ? [] : fields(body, 0);
  if (parts.length % 2) throw new Unreadable();
  const entries: Entry[] = [];
  for (let at = 0; at < parts.length; at += 2) {
    const header = tokens(parts[at] as Buffer);
    if (header.length !== 5) throw new Unreadable();
    entries.push({
      path: parts[at + 1] as Buffer,
      mode: header[1] as Buffer,
      oid: header[3] as Buffer,
    });
  }
  return entries;
}

/** Reads one blob of the batch into `digest`; returns the offset after its delimiter. */
function readBlob(out: Buffer, at: number, oid: Buffer, digest: Hash): number {
  const end = out.indexOf(10, at);
  const line = out.subarray(at, end < 0 ? out.length : end + 1);
  const [id, kind, size, ...rest] = tokens(line).map((token) => token.toString("latin1"));
  if (rest.length > 0 || id !== oid.toString("latin1") || kind !== "blob" || size === undefined)
    throw new Unreadable();
  // A negative size reads to the end of the stream in Python and then fails as truncated.
  const length = SIZE.test(size) ? Number(size.replaceAll("_", "")) : -1;
  const start = at + line.length;
  if (length < 0 || start + length >= out.length || out[start + length] !== 10)
    throw new Unreadable();
  digest.update(out.subarray(start, start + length));
  return start + length + 1;
}

function manifest(git: Git, base: string, tree: string): string {
  const args = ["--raw", "-r", "-z", "--no-abbrev", "--no-renames", "--ignore-submodules=none"];
  const diff = git(["diff-tree", ...args, base, tree, "--"]);
  if (diff.code !== 0) throw new Unreadable();
  const entries = changes(Buffer.from(diff.stdoutBytes));
  const read = (entry: Entry) => !UNREAD.has(entry.mode.toString("latin1"));
  const requests = entries.filter(read).flatMap((entry) => [entry.oid, NEWLINE]);
  const batch = git(["cat-file", "--batch"], Buffer.concat(requests));
  const out = Buffer.from(batch.stdoutBytes);
  const digest = createHash("sha256").update(`${base}\0${tree}\0`, "utf8");
  let at = 0;
  for (const entry of entries) {
    const content = createHash("sha256");
    if (read(entry)) at = readBlob(out, at, entry.oid, content);
    else content.update(entry.oid);
    digest.update(entry.path).update(NUL).update(entry.mode).update(content.digest());
  }
  if (at < out.length || batch.code !== 0) throw new Unreadable();
  return digest.digest("hex");
}

/**
 * The binding a candidate turn records: `{}` when an earlier row of the turn already holds a valid
 * one, else HEAD and the digest of the staged tree's changes from `base`, or the message to show.
 */
export function bindStaged(git: Git, record: Row, previous: Row): Row | string {
  if (Object.keys(previous).length > 0) {
    const { candidate_parent: parent, candidate_sha256: digest } = previous;
    const bound =
      typeof parent === "string" &&
      isCommitSha(parent) &&
      typeof digest === "string" &&
      Array.from(digest).length === 64;
    return bound ? {} : STALE;
  }
  const parent = reviewCommit(git, "HEAD");
  if (parent === undefined) return STAGE;
  const staged = git(["write-tree"]);
  const head = need(record, "head");
  if (typeof head !== "string") throw new PythonRaises("head is not a string");
  if (staged.code !== 0 || staged.text !== `${head}\n`) return STAGE;
  const base = need(record, "base");
  if (typeof base !== "string") throw new PythonRaises("base is not a string");
  try {
    return { candidate_parent: parent, candidate_sha256: manifest(git, base, head) };
  } catch (error) {
    if (error instanceof Unreadable) return RESTORE;
    throw error;
  }
}
