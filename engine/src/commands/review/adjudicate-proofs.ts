// Commit-independent proof verification (`path:line` and `path::symbol`) for `--adjudicate`.
import { strip } from "../../core/yaml.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { isCommitSha, type Git } from "./refs.ts";

const PROOF_REF = pythonRegex(String.raw`^([^:\\\x00-\x1f]+)(?::([1-9][0-9]{0,8})|::([\w.-]+))\Z`);
const ASCII_WS = pythonRegex(String.raw`\s+`);
const NONNEG_INT = pythonRegex(String.raw`^[0-9]+\Z`);
const UTF8_ENC = new TextEncoder();

type ProofCheck = { readonly line?: number | undefined; readonly symbol?: string | undefined };
type PathProofs = { readonly path: string; readonly checks: ProofCheck[] };

const isWord = (b: number): boolean =>
  (b >= 0x30 && b <= 0x39) || (b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a) || b === 0x5f;

function hasWordBytes(blob: Uint8Array, needle: Uint8Array): boolean {
  if (needle.length === 0 || needle.length > blob.length) return false;
  for (let i = 0; i <= blob.length - needle.length; i++) {
    if (blob[i] !== needle[0]) continue;
    let ok = true;
    for (let j = 1; j < needle.length && ok; j++) if (blob[i + j] !== needle[j]) ok = false;
    const pre = i === 0 || !isWord(blob[i - 1] ?? 0);
    const post = i + needle.length === blob.length || !isWord(blob[i + needle.length] ?? 0);
    if (ok && pre && post) return true;
  }
  return false;
}

function parseHeader(buf: Uint8Array, pos: number): readonly [string[], number] | undefined {
  const end = buf.indexOf(0x0a, pos);
  if (end < 0) return undefined;
  let line = "";
  for (let i = pos; i < end; i++) line += String.fromCharCode(buf[i] ?? 0);
  const parts = strip(line).split(ASCII_WS);
  return parts.length === 3 && NONNEG_INT.test(parts[2] ?? "") ? [parts, end + 1] : undefined;
}

function parseProofPaths(refs: readonly string[]): PathProofs[] | undefined {
  const groups: PathProofs[] = [];
  const byPath = new Map<string, PathProofs>();
  for (const ref of refs) {
    const m = PROOF_REF.exec(ref);
    const path = m?.[1];
    if (
      m === null ||
      path === undefined ||
      path === "" ||
      path.split("/").some((p) => p === "" || p === "." || p === "..")
    )
      return undefined;
    const check: ProofCheck = m[2] !== undefined ? { line: Number(m[2]) } : { symbol: m[3] };
    const hit = byPath.get(path);
    if (hit !== undefined) hit.checks.push(check);
    else {
      const entry: PathProofs = { path, checks: [check] };
      byPath.set(path, entry);
      groups.push(entry);
    }
  }
  return groups;
}

function verifyBlobChecks(blob: Uint8Array, checks: readonly ProofCheck[]): boolean {
  let lines = 0;
  for (let i = 0; i < blob.length; i++) if (blob[i] === 0x0a) lines++;
  if (blob.length > 0 && blob[blob.length - 1] !== 0x0a) lines++;
  return checks.every((c) =>
    c.line !== undefined ? c.line <= lines : hasWordBytes(blob, UTF8_ENC.encode(c.symbol ?? "")),
  );
}

function readBatch(git: Git, head: string, groups: readonly PathProofs[]): Uint8Array | undefined {
  try {
    const q = `${head}\n${groups.map((g) => `${head}:${g.path}\n`).join("")}`;
    const proc = git(["cat-file", "--batch"], UTF8_ENC.encode(q));
    return proc.code === 0 ? proc.stdoutBytes : undefined;
  } catch {
    return undefined;
  }
}

/** `verify_proofs`: check `path:line` and `path::symbol` references against the commit at `head`. */
export function verifyProofs(git: Git, head: unknown, refs: readonly string[]): boolean {
  if (refs.length === 0) return true;
  if (typeof head !== "string" || !isCommitSha(head)) return false;
  const groups = parseProofPaths(refs);
  if (groups === undefined) return false;
  const buf = readBatch(git, head, groups);
  if (buf === undefined) return false;
  const h = parseHeader(buf, 0);
  if (h === undefined || h[0][0] !== head || h[0][1] !== "commit") return false;
  let pos = h[1] + Number(h[0][2]) + 1;
  if (pos > buf.length) return false;
  for (const g of groups) {
    const b = parseHeader(buf, pos);
    if (b === undefined || b[0][1] !== "blob") return false;
    const end = b[1] + Number(b[0][2]);
    if (
      end >= buf.length ||
      buf[end] !== 0x0a ||
      !verifyBlobChecks(buf.subarray(b[1], end), g.checks)
    )
      return false;
    pos = end + 1;
  }
  return true;
}
