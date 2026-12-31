import { defer } from "../review/node-round-helpers.ts";
// One reading of the ledger. Recreate this port when the inputs are reloaded or locked.
import { isCommitSha, type Git } from "../review/refs.ts";

function immutable(args: readonly string[]): boolean {
  const [cmd] = args;
  const last = args.at(-1) ?? "";
  if (cmd === "rev-parse") return isCommitSha(last.split("^")[0] ?? "");
  if (cmd === "rev-list") return last.split("..").every(isCommitSha);
  if (cmd === "merge-base") return args.slice(-2).every(isCommitSha);
  if (cmd === "diff-tree") return args.slice(-3, -1).every(isCommitSha);
  if (cmd === "cat-file") return args[1] === "blob" && isCommitSha(last.split(":")[0] ?? "");
  return cmd === "merge-file" && args.includes("--stdout") && args.slice(-3).every(isCommitSha);
}

// ORT can consult worktree, index and tree attributes, including on a renamed path.
// Check effective config, including includes and environment, without reading command values.
function checkDrivers(git: Git) {
  const keys = String.raw`^(merge\..*\.driver|filter\..*\.(clean|smudge|process))$`;
  const result = git(["config", "--name-only", "--get-regexp", keys]);
  if (result.code !== 1 || result.stderr !== "" || result.stdoutBytes.length !== 0)
    defer("cannot rule out external Git drivers or filters");
}

export function rangeSnapshot(git: Git): Git {
  const reads = new Map<string, ReturnType<Git>>();
  return (args, input) => {
    const end = args.indexOf("--");
    const flags = end < 0 ? args : args.slice(0, end);
    if (
      (flags.includes("merge-tree") && flags.includes("--write-tree")) ||
      (flags[0] === "show" && flags.includes("--remerge-diff"))
    )
      checkDrivers(git);
    if (input !== undefined || !immutable(args)) return git(args, input);
    const key = args.join("\0");
    const previous = reads.get(key);
    if (previous) return previous;
    const result = git(args);
    const read = result.code === 0 || (result.code === 1 && args[1] === "--is-ancestor");
    if (read && result.stderr === "") reads.set(key, result);
    return result;
  };
}
