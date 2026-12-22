// Keeps gitattributes from changing the diffs review-pack decides on. The empty tree as
// --attr-source (Git 2.40+) drops in-tree and worktree files, core.attributesFile=/dev/null the
// global one, so only content (a NUL byte) makes a file binary. Git cannot drop
// $GIT_DIR/info/attributes or the system file: a `diff` attribute from them stops the command.
import process from "node:process";

import { runGit, spawnExec, type GitResult } from "../core/entry.ts";
import { pythonRegex } from "../parity/regex.ts";

const version = pythonRegex(String.raw`(\d+)\.(\d+)\S*`);

/** Runs Git with orch_review_lineage's 10 s timeout and throws unless it exits 0. */
export function git(args: readonly string[], input: Uint8Array = new Uint8Array()): GitResult {
  const options = { cwd: process.cwd(), env: process.env, timeoutMs: 10_000, input };
  const result = runGit(spawnExec, args, options);
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.text.trim()}`);
  return result;
}

/** Leading Git options for a diff of `range` that no gitattributes can change. */
export function attributeFreeGit(range: string): string[] {
  const [found = "", major = "0", minor = "0"] = version.exec(git(["version"]).stdout) ?? [];
  if (Number(major) * 1000 + Number(minor) < 2040)
    throw new Error(
      `review-pack --base/--head needs git >= 2.40 (found ${found}); upgrade git or pass --diff FILE`,
    );
  const top = git(["rev-parse", "--show-cdup"]).stdout.trim();
  const empty = git(["hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
  const options = ["-c", "core.attributesFile=/dev/null", `--attr-source=${empty}`];
  const diff = [...options, "diff", "--name-only", "-z", "--no-relative", "--no-renames", range];
  // diff names paths from the top level, check-attr from its working directory.
  const check = ["-C", top, ...options, "check-attr", "-z", "--stdin", "diff"];
  const fields = git(check, git([...diff, "--"]).stdoutBytes).stdout.split("\0");
  for (let at = 0; at + 2 < fields.length; at += 3)
    if (fields[at + 2] !== "unspecified")
      throw new Error(`$GIT_DIR/info/attributes or the system file sets diff for ${fields[at]}`);
  return options;
}
