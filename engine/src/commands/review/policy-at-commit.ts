// #617 P4b: `_load_repo_policy(base_tip=commit)` over Git objects, exported for P3 (`scope`).
import { loadPolicy, type Policy, type PolicyFile } from "../../core/policy.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { validRepoName } from "../landing/identity.ts";
import type { Git } from "./refs.ts";
import { selectedPolicy } from "./round-policy.ts";

type Entry = readonly [mode: string, sha: string];
const latin1 = new TextDecoder("latin1");
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const ascii = new TextDecoder("ascii");
const enc = new TextEncoder();

function readObj(git: Git, args: readonly string[]): Uint8Array {
  const res = git(args);
  if (res.code === 0) return res.stdoutBytes;
  throw new PyValueError("fetch the exact live base commit and its tree from the trusted remote");
}

function tree(git: Git, rev: string, paths: readonly string[]): Map<string, Entry> {
  const raw = readObj(git, ["ls-tree", "-z", rev, "--", ...paths]);
  const map = new Map<string, Entry>();
  for (let start = 0, at = 0; at < raw.length; at++) {
    if (raw[at] !== 0) continue;
    const row = raw.subarray(start, at);
    start = at + 1;
    const tab = row.indexOf(9);
    const parts = tab < 0 ? [] : ascii.decode(row.subarray(0, tab)).split(" ");
    const mode = parts[0];
    const sha = parts[2];
    if (mode !== undefined && sha !== undefined)
      map.set(ascii.decode(row.subarray(tab + 1)), [mode, sha]);
  }
  return map;
}

function readBlob(git: Git, root: Map<string, Entry>, file: PolicyFile): Uint8Array | undefined {
  const isDot = file.startsWith(".agents/");
  const parent = isDot ? root.get(".agents") : undefined;
  if (isDot && !parent) return undefined;
  if (parent && parent[0] !== "040000") throw new Error("expected a committed .agents directory");
  const e = parent
    ? tree(git, parent[1], ["orchestration.md"]).get("orchestration.md")
    : root.get(file);
  if (!e) return undefined;
  if (e[0] !== "100644" && e[0] !== "100755")
    throw new Error("expected a regular committed policy file");
  const blob = readObj(git, ["cat-file", "blob", e[1]]);
  try {
    return enc.encode(utf8.decode(blob));
  } catch {
    throw new Error("expected UTF-8 policy text");
  }
}

/** `_load_repo_policy(repo_dir, check_fs=False, base_tip=commit)` over Git objects only. */
export function policyAtCommit(repoDir: string, commit: string, given?: Git): Policy {
  const git = given ?? checkoutGit({ cwd: repoDir, env: process.env });
  if (latin1.decode(readObj(git, ["cat-file", "-t", commit])) !== "commit\n")
    throw new PyValueError("fetch the exact live base commit from the trusted remote");
  const root = tree(git, commit, [".agents", "AGENTS.md"]);
  let fatal: PyValueError | undefined;
  const read = (file: PolicyFile) => {
    try {
      return readBlob(git, root, file);
    } catch (e) {
      if (e instanceof PyValueError) fatal = e;
      throw e;
    }
  };
  const check = (k: string, v: string) =>
    k === "Repo-name" && !validRepoName(v)
      ? ["Repo-name: invalid value (see references/repo-policy.md)"]
      : [];
  const policy = loadPolicy(repoDir, read, check);
  if (fatal) throw fatal;
  return policy;
}

const repoNameOf = (p: Policy) => {
  const raw = p.fields.get("Repo-name");
  return raw !== undefined && validRepoName(raw) ? raw : undefined;
};
export const repoNameAtCommit = (dir: string, commit: string, given?: Git): string | undefined =>
  repoNameOf(policyAtCommit(dir, commit, given));
export function projectRepoName(root: string): string | undefined {
  const [, p] = selectedPolicy(root, true);
  return p.errors.some((e) => e.startsWith("cannot read ")) ? undefined : repoNameOf(p);
}
