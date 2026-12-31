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

// Inspect both sides as delete/add pairs so a rename cannot hide either attribute.
export function checkDrivers(git: Git, left: string, right: string, base?: string): void {
  const keys = String.raw`^(merge\..*\.driver|filter\..*\.(clean|smudge|process))$`;
  const result = git(["config", "-z", "--name-only", "--get-regexp", keys]);
  const blocked = "cannot rule out external Git drivers or filters";
  if (result.code !== 0 || !result.stdout) return;
  const configured = new Set(result.stdout.split("\0"));
  const fallback = git(["config", "--get", "merge.default"]).text.trim();
  const bases =
    base !== undefined ? [base] : git(["merge-base", "--all", left, right]).text.trim().split("\n");
  const paths: Uint8Array[] = [];
  for (const from of bases) {
    if (!isCommitSha(from)) return;
    for (const to of [left, right]) {
      const names = git(["diff-tree", "--no-renames", "--name-only", "-r", "-z", from, to, "--"]);
      if (names.code !== 0) return;
      paths.push(names.stdoutBytes);
    }
  }
  const input = Buffer.concat(paths);
  if (!input.length) return;
  for (const source of ["", "--cached", ...[...bases, left, right].map((s) => "--source=" + s)]) {
    const attr = git(
      ["check-attr", ...(source ? [source] : []), "-z", "--stdin", "merge", "filter"],
      input,
    );
    if (attr.code !== 0) continue;
    const fields = attr.stdout.split("\0");
    for (let i = 0; i + 2 < fields.length; i += 3) {
      const value = fields[i + 2];
      if (fields[i + 1] === "merge") {
        const driver = value === "unspecified" ? fallback : value;
        if (driver !== undefined && configured.has("merge." + driver + ".driver")) defer(blocked);
      } else if (
        ["clean", "smudge", "process"].some((key) => configured.has("filter." + value + "." + key))
      )
        defer(blocked);
    }
  }
}

export function rangeSnapshot(git: Git): Git {
  const reads = new Map<string, ReturnType<Git>>();
  return (args, input) => {
    const end = args.indexOf("--");
    const flags = end < 0 ? args : args.slice(0, end);
    if (flags.includes("merge-tree") && flags.includes("--write-tree"))
      checkDrivers(
        git,
        flags.at(-2) ?? "",
        flags.at(-1) ?? "",
        flags.find((s) => s.startsWith("--merge-base="))?.slice(13),
      );
    if (flags[0] === "show" && flags.includes("--remerge-diff")) {
      const commit = flags.at(-1) ?? "";
      checkDrivers(git, commit + "^1", commit + "^2");
    }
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
