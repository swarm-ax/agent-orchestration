// #617 P4b: per-commit repository policy reader matching `_base_policy_reader` (orch_policy_parser.py)
// and `_load_repo_policy(base_tip=commit)` (orch_policy.py), exported for P3 (`scope`) to reuse.
import { loadPolicy, type Policy, type PolicyFile } from "../../core/policy.ts";
import { checkoutGit } from "../../review-pack/hermetic-git.ts";
import { PyValueError } from "../landing/forge/errors.ts";
import { validRepoName } from "../landing/identity.ts";
import type { Git } from "./refs.ts";
import { selectedPolicy } from "./round-policy.ts";

type TreeEntry = readonly [mode: string, sha: string];
const utf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: false });
const ascii = new TextDecoder("ascii");
const encoder = new TextEncoder();

function readObject(git: Git, args: readonly string[]): Uint8Array {
  const result = git(args);
  if (result.code !== 0)
    throw new PyValueError("fetch the exact live base commit and its tree from the trusted remote");
  return result.stdoutBytes;
}

function treeEntries(git: Git, revision: string, paths: readonly string[]): Map<string, TreeEntry> {
  const raw = readObject(git, ["ls-tree", "-z", revision, "--", ...paths]);
  const map = new Map<string, TreeEntry>();
  for (let start = 0, at = 0; at < raw.length; at++) {
    if (raw[at] !== 0) continue;
    const row = raw.subarray(start, at);
    start = at + 1;
    const tab = row.indexOf(9);
    if (tab < 0) continue;
    const [mode, , sha] = ascii.decode(row.subarray(0, tab)).split(" ");
    if (mode !== undefined && sha !== undefined)
      map.set(ascii.decode(row.subarray(tab + 1)), [mode, sha]);
  }
  return map;
}

function readCommitted(
  git: Git,
  root: ReadonlyMap<string, TreeEntry>,
  file: PolicyFile,
): Uint8Array | undefined {
  const isDot = file.startsWith(".agents/");
  const parent = isDot ? root.get(".agents") : undefined;
  if (isDot && parent === undefined) return undefined;
  if (parent !== undefined && parent[0] !== "040000")
    throw new Error("expected a committed .agents directory");
  const entry = parent
    ? treeEntries(git, parent[1], ["orchestration.md"]).get("orchestration.md")
    : root.get(file);
  if (entry === undefined) return undefined;
  if (entry[0] !== "100644" && entry[0] !== "100755")
    throw new Error("expected a regular committed policy file");
  try {
    return encoder.encode(utf8.decode(readObject(git, ["cat-file", "blob", entry[1]])));
  } catch {
    throw new Error("expected UTF-8 policy text");
  }
}

/** `_load_repo_policy(repo_dir, check_fs=False, base_tip=commit)` over Git objects only. */
export function policyAtCommit(
  repoDir: string,
  commit: string,
  git: Git = checkoutGit({ cwd: repoDir, env: process.env }),
): Policy {
  if (new TextDecoder("latin1").decode(readObject(git, ["cat-file", "-t", commit])) !== "commit\n")
    throw new PyValueError("fetch the exact live base commit from the trusted remote");
  const root = treeEntries(git, commit, [".agents", "AGENTS.md"]);
  const check = (key: string, value: string): readonly string[] =>
    key === "Repo-name" && !validRepoName(value)
      ? ["Repo-name: invalid value (see references/repo-policy.md)"]
      : [];
  return loadPolicy(repoDir, (file) => readCommitted(git, root, file), check);
}

const repoNameOf = (policy: Policy): string | undefined => {
  const raw = policy.fields.get("Repo-name");
  return raw !== undefined && !policy.invalidFields.has("Repo-name") && validRepoName(raw)
    ? raw
    : undefined;
};

/** The validated `Repo-name` declared at `commit`, or `undefined` when absent or invalid. */
export const repoNameAtCommit = (
  repoDir: string,
  commit: string,
  git: Git = checkoutGit({ cwd: repoDir, env: process.env }),
): string | undefined => repoNameOf(policyAtCommit(repoDir, commit, git));

/** `core._project_options(root).get("Repo-name")`, returning `undefined` on unreadable policy. */
export function projectRepoName(root: string): string | undefined {
  const [, policy] = selectedPolicy(root, true);
  return policy.errors.some((error) => error.startsWith("cannot read "))
    ? undefined
    : repoNameOf(policy);
}
