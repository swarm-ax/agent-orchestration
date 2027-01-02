import { runLedgerCommand } from "../../commands-ledger/entry.ts";
import { logRetroStart } from "../retro/start.ts";
/**
 * Slice C2-mut: the ledger commands (`log`, `history`, `report`, `ledger-check`, `handback`,
 * `digest`) with the native mutations `log --event select|complete|friction|revert` (`--ref` included) and `log --event retro --phase start`, on top of the read-first
 * refusals of `commands-ledger`. `defer` means: run the Python oracle (fail closed, never a guess).
 */
import { blankPathOption } from "../shared/blank-path.ts";
import { guarded, type CommandResult } from "../shared/result.ts";
import { forgeRef } from "./forge-ref.ts";
import { isIssueUrl } from "./friction.ts";
import { argparseRefusal } from "./log-refusals.ts";
import { runLogMutation, type LedgerMutationEnv } from "./log.ts";

export type { LedgerMutationEnv } from "./log.ts";

export function runLedgerMutation(
  command: string,
  argv: readonly string[],
  env: LedgerMutationEnv,
): CommandResult {
  if (
    command === "log" &&
    blankPathOption(argv, ["--assets", "--catalog", "--ledger", "--repo-dir"])
  )
    return { status: "defer", reason: "blank path needs Python" };
  // Python strips URL credentials from `--ref` and says so on stderr. Notes have their own redactor.
  if (command === "log" && argv.some(isForeignUrl))
    return { status: "defer", reason: "URL text needs Python" };
  const first = runLedgerCommand(command, argv, {
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    env: env.env,
    skillVersion: env.skillVersion,
  });
  if (command !== "log" || first.status !== "defer") return first;
  return guarded(
    () =>
      argparseRefusal(argv, env.env) ??
      (isRetro(argv) ? logRetroStart(argv, env) : runLogMutation(argv, env)),
  );
}

/** A URL outside a supported reference or note argument. */
const isForeignUrl = (token: string, at: number, argv: readonly string[]): boolean => {
  if (!token.includes("://")) return false;
  if (token.startsWith("--note=") || (argv[at - 1] === "--note" && !token.startsWith("-")))
    return false;
  const issue = token.startsWith("--issue=");
  if (issue || argv[at - 1] === "--issue") return !isIssueUrl(issue ? token.slice(8) : token);
  const glued = token.startsWith("--ref=");
  const named = glued || argv[at - 1] === "--ref";
  return !named || forgeRef(glued ? token.slice(6) : token) === undefined;
};

function isRetro(argv: readonly string[]): boolean {
  let event = "";
  for (let at = 0; at < argv.length; at++) {
    const token = argv[at] ?? "";
    if (token === "--event") event = argv[++at] ?? "";
    else if (token.startsWith("--event=")) event = token.slice(8);
  }
  return event === "retro";
}
