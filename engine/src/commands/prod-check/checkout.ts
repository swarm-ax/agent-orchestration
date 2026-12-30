import { lstatSync, realpathSync, statSync } from "node:fs";
import { dirname } from "node:path";

import { pyRepr } from "../../core/entry.ts";
import { skillFile } from "../../skill-dir.ts";
import { shellQuote } from "../../supervision/text.ts";
import { usageError } from "../shared/argv.ts";
import { mayColourUsage } from "../shared/help.ts";
import { expandUser, pyJoin, pyNormpath } from "../shared/paths.ts";
import { deferNow, finish, handled, type CommandResult } from "../shared/result.ts";

type Env = Readonly<Record<string, string | undefined>>;

const errno = (error: unknown): string | undefined => (error as NodeJS.ErrnoException).code;

function recoverCheckout(path: string, normalized: string): boolean {
  if (statSync(normalized, { throwIfNoEntry: false })?.isDirectory() !== true) return false;
  let current = "/";
  for (const part of path.split("/")) {
    if (part === "" || part === ".") continue;
    if (part === "..") {
      current = dirname(current);
      continue;
    }
    current = pyJoin(current, part);
    if (lstatSync(current, { throwIfNoEntry: false }) === undefined) continue;
    current = realpathSync.native(current);
    if (!statSync(current).isDirectory()) return false;
  }
  return current === realpathSync.native(normalized);
}

/** The parser checks the actual traversal before accepting the normalized checkout spelling. */
export function checkoutPath(cwd: string, given: string, env: Env): string | undefined {
  const expanded = expandUser(given, env.HOME);
  if (expanded === undefined) return deferNow("checkout home needs the system user database");
  const path = pyJoin(cwd, expanded);
  const normalized = pyNormpath(path);
  try {
    const info = statSync(path, { throwIfNoEntry: false });
    if (info === undefined) return recoverCheckout(path, normalized) ? normalized : undefined;
    if (!info.isDirectory()) return undefined;
    if (
      path.split("/").includes("..") &&
      (statSync(normalized, { throwIfNoEntry: false }) === undefined ||
        realpathSync.native(path) !== realpathSync.native(normalized))
    )
      return deferNow("checkout parent traversal through a symlink needs Python");
  } catch (error) {
    const code = errno(error);
    if (code === undefined) throw error;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return undefined;
    return deferNow("checkout stat needs Python");
  }
  return normalized;
}

export function checkoutRefusal(given: string, argv: readonly string[], env: Env): CommandResult {
  if (mayColourUsage(env)) return deferNow("checkout error may use argparse colours");
  const at = argv.findLastIndex(
    (arg) =>
      arg === "--repo" ||
      arg === "--repo-dir" ||
      arg.startsWith("--repo=") ||
      arg.startsWith("--repo-dir="),
  );
  const end = at + ((argv[at] ?? "").includes("=") ? 1 : 2);
  const command = [
    "python3",
    skillFile("scripts/orch.py", env),
    "prod-check",
    ...argv.slice(0, at),
    "--repo-dir",
    "<checkout>",
    ...argv.slice(end),
  ]
    .map(shellQuote)
    .join(" ");
  const problem =
    `${pyRepr(given)} is not a directory; replace <checkout> with an existing directory\n` +
    `corrected example: ${command}`;
  return handled(2, [], usageError("prod-check", "", problem));
}

export function rejectBlankPath(flag: string, env: Env): never {
  const help = ["python3", skillFile("scripts/orch.py", env), "prod-check", "--help"]
    .map(shellQuote)
    .join(" ");
  finish(
    handled(1, [
      `error: ${flag} requires a non-empty path`,
      `error: 1 problem(s); action: supply a non-empty path to ${flag}; see ${help}`,
    ]),
  );
}
