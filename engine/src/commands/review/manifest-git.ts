// Low-level git and filesystem helpers for deterministic dirty-tree manifest computation.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readdirSync,
  readSync,
} from "node:fs";
import { join } from "node:path";

export type Env = Readonly<Record<string, string | undefined>>;
export interface CheckIgnoreResult {
  readonly status: number | null;
  readonly stdout: Buffer;
  readonly stderr: Buffer;
  readonly error?: Error | undefined;
}
export type CheckIgnoreRunner = (root: string, input: Buffer, env: Env) => CheckIgnoreResult;
export interface RawRow {
  readonly path: Buffer;
  readonly oldMode: string;
  readonly newMode: string;
  readonly oldOid: string;
  readonly newOid: string;
}

const CHUNK = 65536;
const SLASH = Buffer.from("/", "ascii");
const DOT_SLASH = Buffer.from("./", "ascii");
const NUL = Buffer.from("\0", "ascii");

export function isHexSha(value: string, len: number): boolean {
  if (value.length !== len) return false;
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i);
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return false;
  }
  return true;
}

function splitAsciiSpaces(text: string): string[] {
  return text
    .trim()
    .split(" ")
    .filter((part) => part !== "");
}
const TRACE_VARS = [
  "GIT_TRACE",
  "GIT_TRACE_PERFORMANCE",
  "GIT_TRACE_PACK_ACCESS",
  "GIT_TRACE_PACKET",
  "GIT_TRACE_SETUP",
  "GIT_TRACE2",
  "GIT_TRACE2_EVENT",
  "GIT_TRACE2_PERF",
] as const;

export class ManifestError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ManifestError";
  }
}

const gitEnv = (env: Env): Record<string, string | undefined> => {
  const copy: Record<string, string | undefined> = { ...env };
  for (const name of TRACE_VARS) copy[name] = "0";
  return copy;
};

export function gitBytes(
  root: string,
  args: readonly string[],
  env: Env,
  rejectStderr = false,
): Buffer {
  const proc = spawnSync("git", ["--no-replace-objects", ...args], {
    cwd: root,
    env: gitEnv(env),
    maxBuffer: 64 * 1024 * 1024,
  });
  if (proc.error !== undefined || proc.status !== 0)
    throw new ManifestError(`git ${args[0] ?? ""} failed`);
  if (rejectStderr && proc.stderr.length > 0)
    throw new ManifestError(`git ${args[0] ?? ""} reported incomplete traversal`);
  return proc.stdout;
}

export function splitNul(raw: Buffer): Buffer[] {
  if (raw.length === 0) return [];
  const end = raw[raw.length - 1] === 0 ? raw.length - 1 : raw.length;
  const parts: Buffer[] = [];
  for (let pos = 0; ;) {
    const idx = raw.indexOf(0, pos);
    if (idx < 0 || idx >= end) {
      parts.push(raw.subarray(pos, end));
      return parts;
    }
    parts.push(raw.subarray(pos, idx));
    pos = idx + 1;
  }
}

export function utf8Path(buf: Buffer): string {
  const text = buf.toString("utf8");
  if (Buffer.compare(Buffer.from(text, "utf8"), buf) !== 0)
    throw new ManifestError("unreadable working-tree path");
  return text;
}

export function trackedIndexPaths(root: string, env: Env): Buffer[] {
  const raw = gitBytes(root, ["ls-files", "-v", "-z"], env, true);
  return splitNul(raw).map((entry) => {
    const tag = entry[0];
    if (tag === undefined || entry.length < 3 || entry[1] !== 0x20)
      throw new ManifestError("malformed git ls-files output");
    if (tag === 0x53 || (tag >= 0x61 && tag <= 0x7a))
      throw new ManifestError(
        "index entries with assume-unchanged or skip-worktree cannot be bound",
      );
    return entry.subarray(2);
  });
}

const defaultCheckIgnore: CheckIgnoreRunner = (root, input, env) => {
  const proc = spawnSync(
    "git",
    ["--no-replace-objects", "check-ignore", "--no-index", "--stdin", "-z"],
    {
      cwd: root,
      env: gitEnv(env),
      input: utf8Path(input),
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  // Read the buffers directly to preserve their types when scriptc lowers the result.
  return { status: proc.status, stdout: proc.stdout, stderr: proc.stderr, error: proc.error };
};

function parseCheckIgnoreOutput(
  proc: CheckIgnoreResult,
  expected: ReadonlySet<string>,
): Set<string> {
  if (proc.error !== undefined) throw new ManifestError("git check-ignore failed");
  if ((proc.status !== 0 && proc.status !== 1) || proc.stderr.length > 0)
    throw new ManifestError("git check-ignore reported an error");
  if (proc.status === 1 || proc.stdout.length === 0) return new Set();
  if (proc.stdout[proc.stdout.length - 1] !== 0)
    throw new ManifestError("incomplete git check-ignore output");
  const ignored = new Set<string>();
  for (const entry of splitNul(proc.stdout)) {
    if (entry.length < 2 || entry[0] !== 0x2e || entry[1] !== 0x2f)
      throw new ManifestError("unexpected git check-ignore output");
    const key = entry.subarray(2).toString("latin1");
    if (!expected.has(key)) throw new ManifestError("unexpected git check-ignore output");
    ignored.add(key);
  }
  return ignored;
}

export function ignoredPaths(
  root: string,
  relPaths: readonly Buffer[],
  env: Env = process.env,
  runner: CheckIgnoreRunner = defaultCheckIgnore,
): Set<string> {
  if (relPaths.length === 0) return new Set();
  const chunks: Buffer[] = [];
  const expected = new Set<string>();
  for (const p of relPaths) {
    if (p.length === 0 || p[0] === 0x2f || (p[0] === 0x2e && p[1] === 0x2f) || p.includes(0))
      throw new ManifestError("ambiguous path passed to git check-ignore");
    chunks.push(DOT_SLASH, p, NUL);
    expected.add(p.toString("latin1"));
  }
  return parseCheckIgnoreOutput(runner(root, Buffer.concat(chunks), env), expected);
}

function trackedDirSet(paths: readonly Buffer[]): Set<string> {
  const dirs = new Set<string>();
  for (const p of paths) {
    for (let cut = p.lastIndexOf(0x2f); cut > 0; cut = p.lastIndexOf(0x2f, cut - 1)) {
      const key = p.subarray(0, cut).toString("latin1");
      if (dirs.has(key)) break;
      dirs.add(key);
    }
  }
  return dirs;
}

export function scanUntrackedHazards(
  root: string,
  trackedPaths: readonly Buffer[],
  env: Env,
): void {
  const trackedDirs = trackedDirSet(trackedPaths);
  const stack: Buffer[] = [Buffer.alloc(0)];
  for (let relDir = stack.pop(); relDir !== undefined; relDir = stack.pop()) {
    const dirFs = relDir.length > 0 ? join(root, utf8Path(relDir)) : root;
    let names: string[];
    try {
      names = readdirSync(dirFs);
    } catch {
      throw new ManifestError("unreadable working-tree directory");
    }
    const specials: Buffer[] = [];
    const subdirs: Buffer[] = [];
    for (const name of names) {
      if (name === ".git") {
        if (relDir.length > 0)
          throw new ManifestError("nested repositories are not supported for manifest binding");
        continue;
      }
      const nameBuf = Buffer.from(name, "utf8");
      const rel = relDir.length === 0 ? nameBuf : Buffer.concat([relDir, SLASH, nameBuf]);
      let st;
      try {
        st = lstatSync(join(dirFs, name));
      } catch {
        throw new ManifestError("unreadable working-tree path");
      }
      if (st.isDirectory()) (trackedDirs.has(rel.toString("latin1")) ? stack : subdirs).push(rel);
      else if (!st.isFile() && !st.isSymbolicLink()) specials.push(rel);
    }
    if (specials.length > 0 && ignoredPaths(root, specials, env).size < specials.length)
      throw new ManifestError("unsupported special file in working tree");
    if (subdirs.length > 0) {
      const ignored = ignoredPaths(root, subdirs, env);
      for (const s of subdirs) if (!ignored.has(s.toString("latin1"))) stack.push(s);
    }
  }
}

export function verifyCommit(root: string, rev: unknown, env: Env): string {
  if (typeof rev !== "string") throw new ManifestError("invalid commit SHA");
  const norm = rev.toLowerCase();
  if (!isHexSha(norm, 40)) throw new ManifestError("invalid commit SHA");
  const out = gitBytes(root, ["rev-parse", "--verify", "--end-of-options", `${norm}^{commit}`], env)
    .toString("ascii")
    .trim();
  if (out !== norm) throw new ManifestError("commit unavailable");
  return norm;
}

export function parseRawDiff(raw: Buffer): RawRow[] {
  if (raw.length === 0) return [];
  const fields = splitNul(raw);
  if (fields.length % 2 !== 0) throw new ManifestError("incomplete git diff output");
  const rows: RawRow[] = [];
  for (let i = 0; i < fields.length; i += 2) {
    const rawHeader = fields[i];
    const path = fields[i + 1];
    if (rawHeader === undefined || path === undefined || path.length === 0)
      throw new ManifestError("malformed git diff header");
    let text = rawHeader.toString("ascii");
    while (text.startsWith(":")) text = text.slice(1);
    const [oldMode, newMode, oldOid, newOid, status] = splitAsciiSpaces(text);
    if (
      oldMode === undefined ||
      newMode === undefined ||
      oldOid === undefined ||
      newOid === undefined ||
      status === undefined
    )
      throw new ManifestError("malformed git diff header");
    rows.push({ path, oldMode, newMode, oldOid, newOid });
  }
  return rows;
}

export function hashGitBlobs(root: string, oids: readonly string[], env: Env): Map<string, Buffer> {
  const unique = [...new Set(oids)];
  const digests = new Map<string, Buffer>();
  if (unique.length === 0) return digests;
  const proc = spawnSync("git", ["--no-replace-objects", "cat-file", "--batch"], {
    cwd: root,
    env: gitEnv(env),
    input: `${unique.join("\n")}\n`,
    maxBuffer: 256 * 1024 * 1024,
  });
  if (proc.error !== undefined || proc.status !== 0)
    throw new ManifestError("invalid git cat-file batch output");
  const out = proc.stdout;
  let offset = 0;
  for (const oid of unique) {
    const nl = out.indexOf(0x0a, offset);
    if (nl < 0) throw new ManifestError("unexpected git blob object");
    const hdr = splitAsciiSpaces(out.subarray(offset, nl).toString("ascii"));
    const size = hdr.length === 3 ? Number(hdr[2]) : Number.NaN;
    if (
      hdr.length !== 3 ||
      hdr[0] !== oid ||
      hdr[1] !== "blob" ||
      !Number.isSafeInteger(size) ||
      size < 0
    )
      throw new ManifestError("unexpected git blob object");
    offset = nl + 1;
    if (offset + size > out.length) throw new ManifestError("truncated git blob object");
    if (out[offset + size] !== 0x0a) throw new ManifestError("missing git blob delimiter");
    digests.set(
      oid,
      createHash("sha256")
        .update(out.subarray(offset, offset + size))
        .digest(),
    );
    offset += size + 1;
  }
  if (offset !== out.length) throw new ManifestError("invalid git cat-file batch output");
  return digests;
}

export function hashRegularFile(fsPath: string): Buffer {
  let fd: number;
  try {
    fd = openSync(fsPath, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new ManifestError("unreadable working-tree file");
  }
  try {
    if (!fstatSync(fd).isFile())
      throw new ManifestError("working-tree entry changed type during hashing");
    const hash = createHash("sha256");
    const buf = Buffer.allocUnsafe(CHUNK);
    for (;;) {
      const n = readSync(fd, buf, 0, CHUNK, null);
      if (n === 0) break;
      hash.update(n === CHUNK ? buf : buf.subarray(0, n));
    }
    return hash.digest();
  } catch (err) {
    if (err instanceof ManifestError) throw err;
    throw new ManifestError("unreadable working-tree file");
  } finally {
    closeSync(fd);
  }
}
