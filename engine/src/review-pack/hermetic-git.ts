// RED BASELINE (replaced by the fix commit): main's gitDiff patch and #1475's numstat and
// `check-attr diff`, so the knob matrix shows which knobs reach the decisions today.
import { execFileSync } from "node:child_process";
import process from "node:process";

import { runGit, spawnExec, type GitResult } from "../core/entry.ts";

/** Where git runs; tests pass hostile environments. */
export type GitContext = {
  readonly cwd: string;
  readonly env: Readonly<Record<string, string | undefined>>;
};
type HermeticRange = { readonly patch: () => string; readonly numstat: () => Uint8Array };

const here = (): GitContext => ({ cwd: process.cwd(), env: process.env });

function git(
  context: GitContext,
  args: readonly string[],
  input: Uint8Array = new Uint8Array(),
): GitResult {
  const result = runGit(spawnExec, args, { ...context, timeoutMs: 10_000, input });
  if (result.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.text.trim()}`);
  return result;
}

/** The three decision-feeding git calls for BASE...HEAD. */
export function hermeticRange(
  base: string,
  head: string,
  context: GitContext = here(),
): HermeticRange {
  const range = `${base}...${head}`;
  const top = git(context, ["rev-parse", "--show-cdup"]).stdout.trim();
  const empty = git(context, ["hash-object", "-t", "tree", "/dev/null"]).stdout.trim();
  const options = ["-c", "core.attributesFile=/dev/null", `--attr-source=${empty}`];
  const names = ["diff", "--name-only", "-z", "--no-relative", "--no-renames", range, "--"];
  const check = ["-C", top, ...options, "check-attr", "-z", "--stdin", "diff"];
  const fields = git(context, check, git(context, [...options, ...names]).stdoutBytes).stdout;
  const split = fields.split("\0");
  for (let at = 0; at + 2 < split.length; at += 3)
    if (split[at + 2] !== "unspecified")
      throw new Error(`$GIT_DIR/info/attributes or the system file sets diff for ${split[at]}`);
  const patchArgs = [
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--no-relative",
    "--src-prefix=a/",
    "--dst-prefix=b/",
    "--output-indicator-new=+",
    "--output-indicator-old=-",
    "--output-indicator-context= ",
    range,
    "--",
  ];
  const numstatArgs = [
    "--no-replace-objects",
    "-c",
    "core.bigFileThreshold=512m",
    "diff",
    "--numstat",
    "-z",
    "--no-relative",
    "--no-renames",
    "--ignore-submodules=none",
    "--diff-algorithm=myers",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
  ];
  return {
    patch: () =>
      execFileSync("git", patchArgs, {
        cwd: context.cwd,
        env: context.env,
        encoding: "utf8",
        maxBuffer: 32 * 1024 * 1024,
        stdio: ["ignore", "pipe", "pipe"],
      }),
    numstat: () => git(context, [...options, ...numstatArgs, range, "--"]).stdoutBytes,
  };
}
