import { readFileSync } from "node:fs";

import { openPolicy } from "../../host/policy.ts";
import type { AssetsView } from "../../host/types.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import type { BoardEnv } from "./sandbox.ts";
import { readWorktreeAdvisory } from "./worktree-summary.ts";

const MAX_INT32 = 2_147_483_647;
/** Whether `file` writes one of `keys` as a float: the parser reads `5.0` as `5`, Python does not. */
export const writtenAsFloat = (keys: string, file: string): boolean =>
  pythonRegex(
    String.raw`(?:${keys})["']?\s*:\s*[+-]?[0-9_]*(?:\.[0-9_]*|[eE][+-]?[0-9_]+)`,
    "i",
  ).test(readFileSync(file, "utf8"));

export function checkPriorityPolicy(env: BoardEnv): void {
  const policy = openPolicy(checkoutRoot(env.cwd, env.env));
  if (policy.fields.has("Priority") || policy.invalidFields.has("Priority"))
    deferNow("repository policy overrides Priority options");
}

export function validReminderHours(assetsFile: string, hrs: unknown): number {
  const valid = typeof hrs === "number" && Number.isInteger(hrs) && hrs > 0 && hrs <= MAX_INT32;
  if (valid && writtenAsFloat("owner_question_reminder_hours", assetsFile))
    deferNow("owner_question_reminder_hours needs Python");
  return valid ? hrs : 24;
}

export function worktreeSummary(env: BoardEnv, assets: AssetsView): string | undefined {
  return readWorktreeAdvisory({
    cwd: env.cwd,
    assetsPath: env.assetsPath,
    env: env.env ?? process.env,
    assets: assets.raw,
    policy: () => openPolicy(checkoutRoot(env.cwd, env.env)),
  });
}
