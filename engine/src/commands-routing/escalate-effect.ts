// What Python reads again under the ledger lock before it writes an escalation (`validate_effect`,
// orch_identity_admission.py): the ledger, the assets, and the policy and Git files of the working
// directory itself, whatever checkout holds it.
import { readFileSync, statSync } from "node:fs";
import { join } from "node:path";

import { pythonRegex } from "../parity/regex.ts";
import { action, deferNow, handled, type RoutingResult } from "./types.ts";

const TARGET = pythonRegex(String.raw`^ref: (refs/(?:(?!\.\.).)+)\Z`);
const missing = (error: unknown): boolean =>
  ["ENOENT", "ENOTDIR"].includes((error as NodeJS.ErrnoException).code ?? "");

function stat(path: string) {
  try {
    return statSync(path, { bigint: true });
  } catch (error) {
    if (missing(error)) return undefined;
    return deferNow("an input of the write needs Python");
  }
}

/** Every file with its `stat` stamp, or none while it is absent. */
const stamps = (paths: readonly string[]): string =>
  paths
    .map((path) => {
      const at = stat(path);
      if (at === undefined) return "";
      return `${at.dev}:${at.ino}:${at.size}:${at.mtimeNs}:${at.ctimeNs}`;
    })
    .join("\n");

const isFile = (path: string): boolean => stat(path)?.isFile() === true;
const text = (path: string): string => readFileSync(path, "utf8").trim();

/** The files `revision` stamps for the working directory. Python joins the paths Git wrote as is. */
function checkoutFiles(cwd: string): string[] {
  const files = [join(cwd, "AGENTS.md"), join(cwd, ".agents/orchestration.md")];
  const at = (base: string, path: string) => (path.startsWith("/") ? path : join(base, path));
  let gitDir = join(cwd, ".git");
  if (isFile(gitDir)) {
    files.push(gitDir);
    const pointer = text(gitDir);
    gitDir = at(cwd, pointer.startsWith("gitdir: ") ? pointer.slice(8) : pointer);
  }
  const link = join(gitDir, "commondir");
  let common = gitDir;
  if (isFile(link)) {
    files.push(link);
    common = at(gitDir, text(link));
  }
  files.push(join(gitDir, "config.worktree"), join(common, "config"), join(common, "packed-refs"));
  for (const ref of [join(gitDir, "HEAD"), join(common, "refs/remotes/origin/HEAD")]) {
    files.push(ref);
    const target = isFile(ref) ? TARGET.exec(text(ref))?.[1] : undefined;
    if (target !== undefined) files.push(join(common, target));
  }
  return files;
}

export type Effect = { checkoutMoved: () => boolean; inputsMoved: () => boolean };

/** Stamps the files now. Each check tells whether they differ later, under the lock. */
export function watchEffect(cwd: string, inputs: readonly string[]): Effect {
  const checkout = () => stamps(checkoutFiles(cwd));
  const [checkoutBefore, inputsBefore] = [checkout(), stamps(inputs)];
  return {
    checkoutMoved: () => checkout() !== checkoutBefore,
    inputsMoved: () => stamps(inputs) !== inputsBefore,
  };
}

export const evidenceChanged = (): RoutingResult =>
  handled(1, [
    action(
      "fix the selection receipt and rerun escalate: identity evidence changed before admission; repeat the original command",
    ),
  ]);
