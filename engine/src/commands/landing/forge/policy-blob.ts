// F10.4, `orch_landing_base.policy_blob_oid_local`: the policy blob digest of a commit's own tree,
// read with `git --no-replace-objects` and GIT_NO_LAZY_FETCH=1, so neither a replace ref nor a
// promisor fetch can change it. A failed read, an unexpected mode or a malformed row is null.
import { runGit } from "../../../core/entry.ts";
import { isCommitSha } from "../../review/refs.ts";
import { HEX_OID, policyBlobDigest } from "./blobs.ts";
import { DeadlineExpired, INHERITED, remainingDeadline } from "./local-git.ts";
import type { LocalGitPorts } from "./local-git.ts";
import type { PyJson } from "./py-json.ts";

const FILE_MODES = ["100644", "100755"];
// bytes.split(): ASCII whitespace.
const WHITESPACE = new Set([0x20, 0x09, 0x0a, 0x0d, 0x0b, 0x0c]);
const latin1 = new TextDecoder("latin1");

/** A row that `ls_tree` rejects. */
class Malformed extends Error {}

/** `bytes.split()` with no separator. */
function fields(bytes: Uint8Array): Uint8Array[] {
  const found: Uint8Array[] = [];
  let start = -1;
  for (let at = 0; at <= bytes.length; at++) {
    const space = at === bytes.length || WHITESPACE.has(bytes[at] ?? 0);
    if (!space && start < 0) start = at;
    if (space && start >= 0) {
      found.push(bytes.subarray(start, at));
      start = -1;
    }
  }
  return found;
}

/** `bytes.decode("ascii")`, which raises on any byte past 0x7f. */
function ascii(bytes: Uint8Array): string {
  if (bytes.some((byte) => byte > 0x7f)) throw new Malformed();
  return latin1.decode(bytes);
}

/** `ls_tree`'s rows: each NUL-ended `MODE TYPE OID\tNAME` as name -> [mode, lowered oid]. */
function rows(output: Uint8Array): Map<string, readonly [string, string]> {
  const result = new Map<string, readonly [string, string]>();
  let start = 0;
  for (let end = output.indexOf(0); end >= 0; end = output.indexOf(0, start)) {
    const row = output.subarray(start, end);
    start = end + 1;
    const tab = row.indexOf(0x09);
    const meta = fields(tab < 0 ? row : row.subarray(0, tab));
    const [mode, , oid] = meta;
    if (meta.length !== 3 || mode === undefined || oid === undefined) throw new Malformed();
    const name = ascii(tab < 0 ? new Uint8Array() : row.subarray(tab + 1));
    result.set(name, [latin1.decode(mode), ascii(oid).toLowerCase()]);
  }
  return result;
}

/** The oid of a regular file entry, `""` when absent. */
function fileOid(entry: readonly [string, string] | undefined): string {
  if (entry === undefined) return "";
  const [mode, oid] = entry;
  if (!FILE_MODES.includes(mode) || !HEX_OID.test(oid)) throw new Malformed();
  return oid;
}

/** `policy_blob_oid_local(core, repo_dir, commit, deadline=deadline)`. */
export function policyBlobOidLocal(
  ports: LocalGitPorts,
  repoDir: string,
  commit: PyJson,
  deadline: number | null = null,
): string | null {
  if (typeof commit !== "string" || !isCommitSha(commit.toLowerCase())) return null;
  const read = (args: readonly string[]): Uint8Array => {
    const left = remainingDeadline(ports, deadline ?? ports.gitDeadline);
    const run = runGit(ports.exec, ["--no-replace-objects", ...args], {
      cwd: repoDir,
      env: { ...ports.env, GIT_NO_LAZY_FETCH: "1" },
      keepEnv: INHERITED,
      ...(left === null ? {} : { timeoutMs: left * 1000 }),
    });
    if (run.code !== 0) throw new Malformed();
    return run.stdoutBytes;
  };
  try {
    if (latin1.decode(read(["cat-file", "-t", commit.toLowerCase()])) !== "commit\n") return null;
    const root = rows(read(["ls-tree", "-z", commit.toLowerCase(), "--", ".agents", "AGENTS.md"]));
    const agents = root.get(".agents");
    let orchestration = "";
    if (agents !== undefined) {
      const [mode, tree] = agents;
      if (mode !== "040000") return null;
      orchestration = fileOid(
        rows(read(["ls-tree", "-z", tree, "--", "orchestration.md"])).get("orchestration.md"),
      );
    }
    return policyBlobDigest(orchestration, fileOid(root.get("AGENTS.md")));
  } catch (error) {
    if (error instanceof Malformed || error instanceof DeadlineExpired) return null;
    throw error;
  }
}
