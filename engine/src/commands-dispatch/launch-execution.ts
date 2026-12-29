// Execution options that produce a payload or a refusal without invoking the child harness.
import { accessSync, constants, lstatSync, statSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";

import {
  AssetsContentionError,
  AssetsTargetError,
  assetsLockPath,
} from "../commands/assets/lock.ts";
import { inferProbe, UNPROVEN } from "../host/quirks.ts";
import { pythonRegex } from "../parity/regex.ts";
import { finishStaticProbe, finishLaunchLocks, launchGateLedger } from "./launch-gate.ts";
import { readableLaunchLock } from "./launch-lock-state.ts";
import {
  cleanupLaunchPayload,
  defaultPayloadPath,
  formatCodexCommand,
  safeRealPath,
  validatePayloadTarget,
  type LaunchPayload,
  type LaunchWorkspace,
} from "./launch-payload.ts";
import type { ResolvedOffer } from "./launch-roles.ts";
import { action, deferNow, handled, type DispatchEnv, type DispatchResult } from "./result.ts";

export { finishLaunchLocks, launchGateLedger };

export type OutputTarget = { path: string; display: string };

const trailingSlash = pythonRegex(String.raw`/+\Z`);
const sessionUuid = pythonRegex(
  String.raw`^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\Z`,
);
const languageTag = pythonRegex(String.raw`^[A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8})*\Z`);

const isLangTag = (value: unknown): value is string =>
  typeof value === "string" && languageTag.test(value);

export function launchLanguage(preferred: unknown, policy?: string, conversation?: string): string {
  if (isLangTag(preferred)) return preferred;
  if (isLangTag(policy)) return policy;
  return conversation ?? "the owner's message language";
}

export function outputTarget(
  specAbs: string,
  harness: string,
  cwd: string,
  out?: string,
): OutputTarget {
  const display = out ?? defaultPayloadPath(specAbs, harness);
  return { path: resolve(cwd, display), display };
}

function checkOutputState(path: string, env: DispatchEnv, ledger?: string): void {
  const assets = safeRealPath(resolve(env.cwd, env.assetsPath));
  const journal = safeRealPath(
    ledger === undefined ? resolve(dirname(assets), "ledger.jsonl") : resolve(env.cwd, ledger),
  );
  const real = safeRealPath(path);
  if (
    real === assets ||
    real === journal ||
    real.startsWith(journal + ".") ||
    real.startsWith(assetsLockPath(assets))
  )
    deferNow("explicit output overlaps launch state");
}

export function checkExplicitOutput(target: OutputTarget, env: DispatchEnv, ledger?: string): void {
  checkOutputState(target.path, env, ledger);
  // Python opens the spelling it received. Normalization can change which inode it opens.
  const segments = target.display.split("/");
  if (
    target.display.includes("\0") ||
    target.display.startsWith("//") ||
    segments.includes("..") ||
    ["", "."].includes(segments.at(-1) ?? "")
  )
    deferNow("explicit output path needs Python");
  try {
    validatePayloadTarget(target.path);
    const file = lstatSync(target.path, { throwIfNoEntry: false });
    if (file !== undefined) {
      if (!file.isFile() || file.nlink !== 1) deferNow("explicit output target needs Python");
      accessSync(target.path, constants.W_OK);
      accessSync(dirname(target.path), constants.W_OK | constants.X_OK);
    }
    for (let dir = dirname(target.path); dir !== dirname(dir); dir = dirname(dir)) {
      if (lstatSync(dir, { throwIfNoEntry: false })?.isSymbolicLink() === true)
        deferNow("explicit output target needs Python");
    }
  } catch {
    deferNow("explicit output target needs Python");
  }
}

const probeLockReason = "static probe assets lock needs Python";

export function checkStaticProbe(env: DispatchEnv): void {
  const lock = assetsLockPath(resolve(env.cwd, env.assetsPath));
  try {
    accessSync(dirname(lock), constants.W_OK | constants.X_OK);
    if (!readableLaunchLock(lock)) deferNow(probeLockReason);
  } catch {
    deferNow(probeLockReason);
  }
}

/** Reproduce the static probe before returning a preview or cleaning a refused payload. */
export function finishCheckedStaticProbe(env: DispatchEnv): void {
  checkStaticProbe(env);
  try {
    finishStaticProbe(env);
  } catch (error) {
    if (error instanceof AssetsTargetError || error instanceof AssetsContentionError)
      deferNow(probeLockReason);
    throw error;
  }
}

export function refuseExecution(target: OutputTarget, message: string): DispatchResult {
  return handled(1, [...cleanupLaunchPayload(target.path, target.display), action(message)]);
}

export function executionError(
  isCodex: boolean,
  options: {
    profile?: string | undefined;
    resume?: string | undefined;
    language?: string | undefined;
  },
): string | undefined {
  const { profile, resume, language } = options;
  if (!isCodex && (profile !== undefined || resume !== undefined))
    return "pass --harness codex with --resume or --codex-profile";
  if (resume !== undefined && !sessionUuid.test(resume))
    return "pass the original Codex session UUID with --resume";
  if (language !== undefined && !isLangTag(language))
    return "pass a language tag with --conversation-language";
  return undefined;
}

function expandPath(path: string, env: DispatchEnv): string {
  if (!path.startsWith("~")) return path;
  const home = env.env?.HOME ?? process.env.HOME;
  if (home === undefined || (path !== "~" && !path.startsWith("~/")))
    deferNow("Codex path needs Python expanduser");
  return home.replace(trailingSlash, "") + path.slice(1) || "/";
}

function codexHomeIsDirectory(path: string, cwd: string): boolean {
  // Preserve symlink/.. traversal as open(2) would see it.
  const fromCwd = isAbsolute(path) ? path : cwd + "/" + path;
  try {
    return statSync(fromCwd).isDirectory();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    return deferNow("Codex home discovery needs Python");
  }
}

export function hasCodexHome(env: DispatchEnv): boolean {
  const configured = env.env === undefined ? process.env.CODEX_HOME : env.env.CODEX_HOME;
  if (
    configured !== undefined &&
    configured !== "" &&
    codexHomeIsDirectory(expandPath(configured, env), env.cwd)
  )
    return true;
  const home = env.env?.HOME ?? process.env.HOME;
  return home !== undefined && home !== "" && codexHomeIsDirectory(home + "/.codex", env.cwd);
}

function codexWorkdir(ws: LaunchWorkspace, repoDir: string, env: DispatchEnv): string | undefined {
  const path =
    ws.strategy === "existing_worktree" ? expandPath(ws.worktreePath ?? "", env) : repoDir;
  if (path.startsWith("//") && !path.startsWith("///")) deferNow("Codex workdir needs Python path");
  const workdir = resolve(repoDir, path);
  try {
    return statSync(workdir).isDirectory() ? workdir : undefined;
  } catch {
    return undefined;
  }
}

function codexConfiguration(offer: ResolvedOffer, profile?: string): { home?: string } | string {
  const { codexModelFamily, codexPool, provider } = offer;
  const pool = codexPool ?? new Map([["id", provider]]);
  const id = pool.get("id");
  if (typeof id !== "string") deferNow("Codex provider identity needs Python");
  const probe = inferProbe(pool, id);
  if (probe === UNPROVEN) deferNow("Codex probe configuration needs Python");
  const kind = probe === undefined ? undefined : probe.get("kind");
  const codex = kind === "codex";
  if (codexModelFamily !== "openai" && !codex)
    return "rerun launch with Codex discovery and dispatch through this harness";
  const home = codex && probe !== undefined ? probe.get("codex_home") : undefined;
  if (home !== undefined && home !== null && typeof home !== "string")
    deferNow("Codex home needs Python");
  if (
    provider !== "codex" &&
    (profile === undefined || profile === "") &&
    (home === undefined || home === null || home === "")
  )
    return "pass --codex-profile for the selected Codex instance, or rerun with the active instance's offers";
  return typeof home === "string" && home !== "" ? { home } : {};
}

export function buildCodexPayload(
  payload: LaunchPayload,
  offer: ResolvedOffer,
  ws: LaunchWorkspace,
  repoDir: string,
  env: DispatchEnv,
  options: { profile?: string | undefined; resume?: string | undefined },
): LaunchPayload | string {
  const { profile, resume } = options;
  const config = codexConfiguration(offer, profile);
  if (typeof config === "string") return config;
  if (ws.strategy === "worktree")
    return "create the requested Git worktree and set workspace.strategy to existing_worktree before launching Codex";
  const workdir = codexWorkdir(ws, repoDir, env);
  if (workdir === undefined)
    return "pass an existing repository or worktree directory in the launch spec";
  const home = config.home ?? env.env?.CODEX_HOME;
  const expandedHome = home === undefined || home === "" ? undefined : expandPath(home, env);
  const cmd = formatCodexCommand({
    workdir,
    modelId: offer.model,
    effort: offer.effort,
    serviceTier: offer.serviceTier,
    prompt: payload.message,
    profile: profile ?? null,
    resume: resume ?? null,
    codexHome:
      expandedHome === undefined
        ? null
        : expandedHome.startsWith("/")
          ? expandedHome
          : resolve(env.cwd, expandedHome),
  });
  return {
    ...payload,
    ...(cmd.codexHome === undefined ? {} : { codexHome: cmd.codexHome }),
    harness: "codex",
    cwd: workdir,
    argv: cmd.argv,
    command: cmd.command,
  };
}
