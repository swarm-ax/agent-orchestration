// Deterministic candidate-hash manifests binding dirty-tree clean reviews to matching commits.
import { createHash } from "node:crypto";
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { join } from "node:path";

import {
  gitBytes,
  hashGitBlobs,
  hashRegularFile,
  ignoredPaths,
  isHexSha,
  ManifestError,
  parseRawDiff,
  scanUntrackedHazards,
  splitNul,
  trackedIndexPaths,
  utf8Path,
  verifyCommit,
  type CheckIgnoreResult,
  type CheckIgnoreRunner,
  type Env,
} from "./manifest-git.ts";
import { truthy, type Row } from "./projection.ts";

export { ignoredPaths, ManifestError };
export type { CheckIgnoreResult, CheckIgnoreRunner, Env };

export interface ManifestEntry {
  readonly path: Buffer;
  readonly mode: string;
  readonly digest: Buffer;
}

export const MANIFEST_VERSION = Buffer.from("orch-review-manifest-v1\0", "ascii");
export const DELETED_MODE = "000000";
export const DELETED_DIGEST: Buffer = Buffer.alloc(32);
export const ALLOWED_MODES: ReadonlySet<string> = new Set(["100644", "100755", "120000"]);

const NUL = Buffer.from("\0", "ascii");

export function validDigest(value: unknown): value is string {
  return typeof value === "string" && isHexSha(value, 64);
}

export function manifestDigest(base: string, entries: readonly ManifestEntry[]): string {
  const norm = base.toLowerCase();
  if (!isHexSha(norm, 40)) throw new ManifestError("invalid base commit SHA");
  const hash = createHash("sha256");
  hash.update(MANIFEST_VERSION);
  hash.update(Buffer.from(`${norm}\0`, "ascii"));
  for (const { path, mode, digest } of [...entries].sort((a, b) =>
    Buffer.compare(a.path, b.path),
  )) {
    if (mode !== DELETED_MODE && !ALLOWED_MODES.has(mode))
      throw new ManifestError("unsupported manifest entry mode");
    if (digest.length !== 32) throw new ManifestError("invalid manifest entry digest");
    hash.update(Buffer.from(`${mode}\0${path.length}:`, "ascii"));
    hash.update(path);
    hash.update(NUL);
    hash.update(digest);
  }
  return hash.digest("hex");
}

export function committedEntries(
  root: string,
  base: string,
  head: string,
  env: Env = process.env,
): ManifestEntry[] {
  const baseSha = verifyCommit(root, base, env);
  const headSha = verifyCommit(root, head, env);
  const args = [
    "diff-tree",
    "--raw",
    "-r",
    "-z",
    "--no-abbrev",
    "--no-renames",
    "--ignore-submodules=none",
    baseSha,
    headSha,
    "--",
  ];
  const rows = parseRawDiff(gitBytes(root, args, env));
  const oids: string[] = [];
  for (const { oldMode, newMode, newOid } of rows) {
    if (oldMode === "160000" || newMode === "160000")
      throw new ManifestError("submodules and gitlinks are not supported for manifest binding");
    if (newMode !== DELETED_MODE && !ALLOWED_MODES.has(newMode))
      throw new ManifestError("unsupported git mode in committed range");
    if (newMode !== DELETED_MODE) oids.push(newOid);
  }
  const blobs = hashGitBlobs(root, oids, env);
  return rows
    .map(({ path, newMode, newOid }): ManifestEntry => {
      if (newMode === DELETED_MODE) return { path, mode: DELETED_MODE, digest: DELETED_DIGEST };
      const digest = blobs.get(newOid);
      if (digest === undefined) throw new ManifestError("unexpected git blob object");
      return { path, mode: newMode, digest };
    })
    .sort((a, b) => Buffer.compare(a.path, b.path));
}

function collectCandidates(root: string, baseSha: string, env: Env) {
  const common = [
    "--raw",
    "-z",
    "--no-abbrev",
    "--no-renames",
    "--ignore-submodules=none",
    baseSha,
    "--",
  ];
  const raw = gitBytes(root, ["-c", "core.filemode=true", "diff-index", ...common], env, true);
  const cached = gitBytes(
    root,
    ["-c", "core.filemode=true", "diff-index", "--cached", ...common],
    env,
    true,
  );
  const baseInfo = new Map<string, { readonly oldMode: string; readonly oldOid: string }>();
  const pathMap = new Map<string, Buffer>();
  for (const row of [...parseRawDiff(cached), ...parseRawDiff(raw)]) {
    if (row.oldMode === "160000" || row.newMode === "160000")
      throw new ManifestError("submodules and gitlinks are not supported for manifest binding");
    if (row.oldMode !== DELETED_MODE && !ALLOWED_MODES.has(row.oldMode))
      throw new ManifestError("unsupported git mode in base tree");
    if (row.newMode !== DELETED_MODE && !ALLOWED_MODES.has(row.newMode))
      throw new ManifestError("unsupported git mode in working tree");
    const key = row.path.toString("latin1");
    baseInfo.set(key, { oldMode: row.oldMode, oldOid: row.oldOid });
    pathMap.set(key, row.path);
  }
  const others = gitBytes(root, ["ls-files", "--others", "--exclude-standard", "-z"], env, true);
  for (const path of splitNul(others)) {
    if (path.length === 0) continue;
    if (path[path.length - 1] === 0x2f)
      throw new ManifestError("nested repositories are not supported for manifest binding");
    pathMap.set(path.toString("latin1"), path);
  }
  return {
    baseInfo,
    candidates: Array.from(pathMap.values()).sort((a, b) => Buffer.compare(a, b)),
  };
}

function statWorkingEntry(fsPath: string, oldMode: string) {
  let st;
  try {
    st = lstatSync(fsPath);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR")
      return oldMode !== DELETED_MODE
        ? ({ kind: "deleted" } as const)
        : ({ kind: "skip" } as const);
    throw new ManifestError("unreadable working-tree path");
  }
  if (st.isFile())
    return {
      kind: "present",
      mode: (st.mode & 0o100) !== 0 ? "100755" : "100644",
      digest: hashRegularFile(fsPath),
    } as const;
  if (st.isSymbolicLink()) {
    try {
      return {
        kind: "present",
        mode: "120000",
        digest: createHash("sha256").update(readlinkSync(fsPath, "buffer")).digest(),
      } as const;
    } catch {
      throw new ManifestError("unreadable symlink");
    }
  }
  if (st.isDirectory()) {
    if (existsSync(join(fsPath, ".git")))
      throw new ManifestError("nested repositories are not supported for manifest binding");
    if (oldMode !== DELETED_MODE) return { kind: "deleted" } as const;
    throw new ManifestError("unexpected directory entry in working tree");
  }
  throw new ManifestError("unsupported special file in working tree");
}

export function workingTreeEntries(
  root: string,
  base: string,
  env: Env = process.env,
): ManifestEntry[] {
  const baseSha = verifyCommit(root, base, env);
  if (gitBytes(root, ["ls-files", "--unmerged", "-z"], env, true).length > 0)
    throw new ManifestError("unmerged index entries cannot be bound");
  const trackedPaths = trackedIndexPaths(root, env);
  const { baseInfo, candidates } = collectCandidates(root, baseSha, env);
  scanUntrackedHazards(root, trackedPaths, env);
  const present: {
    readonly path: Buffer;
    readonly mode: string;
    readonly digest: Buffer;
    readonly oldMode: string;
    readonly oldOid: string | undefined;
  }[] = [];
  const entries: ManifestEntry[] = [];
  const compareOids: string[] = [];
  for (const path of candidates) {
    const relStr = utf8Path(path);
    if (relStr.startsWith("/") || relStr.split("/").includes(".."))
      throw new ManifestError("unsafe path in working tree");
    const old = baseInfo.get(path.toString("latin1"));
    const oldMode = old?.oldMode ?? DELETED_MODE;
    const inspected = statWorkingEntry(join(root, relStr), oldMode);
    if (inspected.kind === "skip") continue;
    if (inspected.kind === "deleted") {
      entries.push({ path, mode: DELETED_MODE, digest: DELETED_DIGEST });
      continue;
    }
    if (oldMode === inspected.mode && old?.oldOid !== undefined) compareOids.push(old.oldOid);
    present.push({
      path,
      mode: inspected.mode,
      digest: inspected.digest,
      oldMode,
      oldOid: old?.oldOid,
    });
  }
  const baseDigests = hashGitBlobs(root, compareOids, env);
  for (const item of present) {
    const baseDigest = item.oldOid === undefined ? undefined : baseDigests.get(item.oldOid);
    if (
      item.oldMode === item.mode &&
      baseDigest !== undefined &&
      Buffer.compare(baseDigest, item.digest) === 0
    )
      continue;
    entries.push({ path: item.path, mode: item.mode, digest: item.digest });
  }
  return entries.sort((a, b) => Buffer.compare(a.path, b.path));
}

export const committedManifest = (
  root: string,
  base: string,
  head: string,
  env: Env = process.env,
): string => manifestDigest(base, committedEntries(root, base, head, env));

export const workingTreeManifest = (root: string, base: string, env: Env = process.env): string =>
  manifestDigest(base, workingTreeEntries(root, base, env));

export const rangeManifest = (
  root: string,
  base: string,
  head: string,
  options: { readonly dirty?: boolean; readonly env?: Env } = {},
): string =>
  options.dirty === true
    ? workingTreeManifest(root, base, options.env)
    : committedManifest(root, base, head, options.env);

export function attachManifest(
  root: string,
  record: Row,
  env: Env = process.env,
  computeWorkingTree: (root: string, base: string, env: Env) => string = workingTreeManifest,
): Record<string, string> {
  const { base, head } = record;
  if (
    record.dirty !== true ||
    truthy(record.candidate_sha256) ||
    truthy(record.delta_from) ||
    truthy(record.resolves) ||
    ["scope", "old_base", "old_head"].some((k) => Object.hasOwn(record, k)) ||
    typeof base !== "string" ||
    typeof head !== "string" ||
    base === "" ||
    head === ""
  )
    return {};
  try {
    const current = gitBytes(
      root,
      ["rev-parse", "--verify", "--end-of-options", "HEAD^{commit}"],
      env,
    )
      .toString("ascii")
      .trim()
      .toLowerCase();
    if (current !== head) return {};
    const wt = computeWorkingTree(root, base, env);
    return wt !== committedManifest(root, base, head, env) ? { candidate_manifest_sha256: wt } : {};
  } catch (err) {
    if (
      err instanceof ManifestError ||
      (err instanceof Error && typeof (err as NodeJS.ErrnoException).code === "string")
    )
      return {};
    throw err;
  }
}
