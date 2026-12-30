import { lstatSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

import { isWholeDecimal, preference } from "../../core/assets.ts";
import { openAssets } from "../../host/assets.ts";
import { openPolicy } from "../../host/policy.ts";
import { pythonRegex } from "../../parity/regex.ts";
import { checkoutRoot } from "../selection/io.ts";
import { deferNow } from "../selection/types.ts";
import { lexical, THREAD_ID_MAX } from "./args.ts";
import { absent, type BoardEnv } from "./sandbox.ts";

export const nonAscii = (text: string): boolean => Buffer.byteLength(text) !== text.length;

const INT_MAX = 2 ** 31 - 1;
const BOARD_LIMIT = pythonRegex(
  String.raw`^\{[ \t]*"thread_id_max_chars"[ \t]*:[ \t]*([1-9][0-9]*)[ \t]*\}\Z`,
);
export function snapshotPolicy(root: string): ReturnType<typeof openPolicy> {
  for (const file of [".agents/orchestration.md", "AGENTS.md"]) {
    const path = join(root, file);
    if (!absent(path) && (lstatSync(path).mode & 0o444) === 0)
      deferNow("repo policy present or unreadable");
  }
  return openPolicy(root);
}

function localLimit(env: BoardEnv, vars: NodeJS.ProcessEnv): number {
  if (lexical.test(env.assetsPath) || nonAscii(env.assetsPath)) deferNow("path form needs Python");
  const assets = absent(resolve(env.cwd, env.assetsPath))
    ? undefined
    : openAssets({ ...env, env: vars }, false, true);
  const board = assets === undefined ? undefined : preference(assets.raw, "board");
  const local = assets?.board.threadIdMax;
  return typeof local === "number" &&
    Number.isSafeInteger(local) &&
    local > 0 &&
    local <= INT_MAX &&
    board instanceof Map &&
    !isWholeDecimal(board, "thread_id_max_chars")
    ? local
    : THREAD_ID_MAX;
}

export function snapshotLimit(env: BoardEnv, repo: string | undefined): number {
  const vars = env.env ?? process.env;
  const fallback = localLimit(env, vars);
  const cwd = repo === undefined ? env.cwd : resolve(env.cwd, repo);
  if (nonAscii(cwd) || (repo !== undefined && repo.split("/").includes("..")))
    deferNow("path form needs Python");
  if (repo !== undefined && statSync(cwd, { throwIfNoEntry: false })?.isDirectory() !== true)
    deferNow("snapshot repo needs Python");
  let policy = snapshotPolicy(repo === undefined ? checkoutRoot(cwd, vars) : cwd);
  if (repo !== undefined && !policy.found) policy = snapshotPolicy(checkoutRoot(cwd, vars));
  return boardLimit(policy, fallback);
}

export function boardLimit(policy: ReturnType<typeof snapshotPolicy>, fallback: number): number {
  const raw = policy.fields.get("Board");
  if (raw === undefined) return fallback;
  const match = BOARD_LIMIT.exec(raw);
  const max = Number(match?.[1]);
  if (!Number.isSafeInteger(max)) return deferNow("repository policy overrides Board options");
  return max <= INT_MAX ? max : fallback;
}
