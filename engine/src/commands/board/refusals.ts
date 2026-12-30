// The argument refusals of `board_cmd`, and what it reads before them on a host with assets.
import { statSync } from "node:fs";

import { openAssets } from "../../host/assets.ts";
import { openPolicy } from "../../host/policy.ts";
import { utf8Io } from "../../host/text.ts";
import { checkoutRoot } from "../selection/io.ts";
import { action, deferNow, handled, type SelectionResult } from "../selection/types.ts";
import { isThreadId, lexical, pathFlag, THREAD_ID_MAX, type Parsed } from "./args.ts";
import { repository } from "./issue-flow-repo.ts";
import type { BoardEnv } from "./sandbox.ts";
import { checkBoardCaller, clock } from "./state.ts";

export function checkJsonArgs(parsed: Parsed, vars: NodeJS.ProcessEnv): void {
  if (
    ["--ack-version", "--all", "--nudge", "--publish", "--reconcile", "--forge-repo"].some((flag) =>
      parsed.flags.has(flag),
    )
  )
    deferNow("board JSON flag combination needs Python");
  utf8Io(vars);
  checkBoardCaller(vars, parsed);
  clock(parsed, vars);
}

/** What `board_cmd` reads before its first refusal: assets, then the repository policy. */
export function requireRealHost(env: BoardEnv, parsed: Parsed): ReturnType<typeof openAssets> {
  const vars = env.env ?? process.env;
  utf8Io(vars);
  checkBoardCaller(vars, parsed);
  // Preserve integral floats for forgeOpts, whose integer preferences reject them.
  const assets = openAssets({ cwd: env.cwd, assetsPath: env.assetsPath, env: vars }, false, true);
  const { board } = assets;
  if (board.threadIdMax !== undefined && board.threadIdMax !== THREAD_ID_MAX)
    deferNow("board.thread_id_max_chars is not the default");
  if (openPolicy(checkoutRoot(env.cwd, env.env)).fields.has("Board"))
    deferNow("repository policy overrides Board options");
  return assets;
}

/** `os.path.isdir`: any error is false. */
function isDirectory(path: string): boolean {
  try {
    return statSync(path).isDirectory();
  } catch {
    return false;
  }
}

/** The argument refusals of `board_cmd`, in its order. */
export function refusal(
  parsed: Parsed,
  flag: string | undefined,
  pdir: string,
): SelectionResult | undefined {
  if (parsed.flags.has("--all")) return handled(1, [action("pass --models with --all")]);
  const mine = parsed.flags.get("--mine");
  if (typeof mine === "string" && !isThreadId(mine))
    return handled(1, [action("pass a valid owner conversation ID with --mine")]);
  const forgeRepo = parsed.flags.get("--forge-repo");
  if (typeof forgeRepo === "string" && forgeRepo !== "" && repository(forgeRepo) === null)
    return handled(1, [action("pass --forge-repo HOST/REPO with a valid repository name")]);
  const version = parsed.flags.get("--ack-version");
  if (typeof version === "string" && version !== "") {
    if (lexical.test(flag ?? "")) deferNow("path form needs Python");
    if (mine === undefined || !isDirectory(pdir))
      return handled(1, [action("pass --mine and an existing plans directory with --ack-version")]);
  }
  if (pathFlag(parsed, "--publish") !== undefined && parsed.flags.has("--nudge"))
    return handled(1, ["error: 1 problem(s); action: run --nudge separately from --publish"]);
  return undefined;
}
