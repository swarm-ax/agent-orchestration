import { closeSync, constants, openSync, readdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import {
  admitDiscovery,
  extractFlag,
  hasFlag,
  hasHelpFlag,
  hookRejectionNote,
  setupNote,
  staleAdvice,
  tryLoadAssetsMap,
} from "../host/discovery-guard.ts";
import { argvDefer } from "./argv-defer.ts";
import { ownDir, recordDir } from "./record.ts";
import type { Env } from "./router.ts";

export { deferHealthNote } from "./defer-health.ts";

const MARKER_FLAGS =
  constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW;
const PREFIX = "engine-failed-";
const KEEP_DAYS = 30;

function safeCommand(name: string): boolean {
  if (name === "" || name.length > 64) return false;
  for (let at = 0; at < name.length; at++) {
    const code = name.charCodeAt(at);
    const ok = (code >= 0x61 && code <= 0x7a) || (code >= 0x30 && code <= 0x39) || code === 0x2d;
    if (!ok) return false;
  }
  return true;
}

function pruneOld(dir: string, today: string): void {
  try {
    const oldest = new Date(Date.parse(today) - KEEP_DAYS * 86_400_000).toISOString().slice(0, 10);
    const cutoff = `${PREFIX}${oldest}-`;
    for (const name of readdirSync(dir)) {
      if (
        name.startsWith(PREFIX) &&
        name.length > cutoff.length &&
        name.slice(0, cutoff.length) < cutoff
      ) {
        rmSync(join(dir, name), { force: true });
      }
    }
  } catch {
    return;
  }
}

export function failureNote(env: Env, command: string): string | undefined {
  if (!safeCommand(command)) return undefined;
  try {
    const dir = recordDir(env);
    if (dir === undefined || !ownDir(dir)) return undefined;
    const day = new Date().toISOString().slice(0, 10);
    const fd = openSync(join(dir, `${PREFIX}${day}-${command}`), MARKER_FLAGS, 0o600);
    closeSync(fd);
    pruneOld(dir, day);
    return (
      `note: the TypeScript engine failed on ${command} and fell back to Python; ` +
      `to pin it to Python, set preferences.runtime.slice_overrides.${command}: python (or AO_ENGINE=python)\n`
    );
  } catch {
    return undefined;
  }
}

/** Only a completed command can claim the hourly advisory. */
export function discoveryOutput(
  argv: readonly string[],
  env: Env,
  cwd: string,
  exitCode: number,
  stderr: string,
): string {
  if (argv[0] === "select") {
    const note =
      hasHelpFlag(argv) || stderr.startsWith("usage:") ? "" : hookRejectionNote({ argv, env, cwd });
    return note + staleAdvice(env, stderr);
  }
  if (argv[0] !== "check" || exitCode !== 0 || hasHelpFlag(argv)) return stderr;
  const subArgv = argv.slice(1);
  const assetsFlag = extractFlag(subArgv, "--assets");
  const assets = tryLoadAssetsMap(env, cwd, assetsFlag);
  const setup = hasFlag(subArgv, "--available") ? "" : setupNote(env, cwd, assets);
  const admitted = admitDiscovery({
    command: "check",
    argv: subArgv,
    env,
    cwd,
    assets,
    ...(assets === undefined && assetsFlag !== undefined ? { assetsFile: assetsFlag } : {}),
  });
  const offline =
    admitted.kind === "admitted" && admitted.offlineNote !== undefined
      ? staleAdvice(env, admitted.offlineNote)
      : "";
  return stderr + setup + offline;
}

/** A deferral with Python disallowed: exit 2 only for a line argparse rejects. */
export function deferredRefusal(
  command: string,
  argv: readonly string[],
  reason: string,
): { code: number; text: string } {
  if (argvDefer(command, argv) === "usage")
    return {
      code: 2,
      text: `error: invalid arguments for orch ${command}\naction: run orch ${command} --help and correct the arguments\n`,
    };
  return {
    code: 1,
    text: `error: ${reason}\naction: this orch ${command} call is not ported to the engine; rerun with AO_ALLOW_PYTHON unset so Python answers\n`,
  };
}
