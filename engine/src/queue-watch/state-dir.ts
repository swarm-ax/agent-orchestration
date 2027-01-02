import { lstatSync, realpathSync } from "node:fs";
import { homedir, tmpdir, userInfo } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import process from "node:process";

export type Env = Readonly<Record<string, string | undefined>>;

export function stateDir(env: Env): string | undefined {
  const xdg = env["XDG_STATE_HOME"] ?? "";
  const home = env["HOME"] ?? "";
  const state = isAbsolute(xdg) ? xdg : isAbsolute(home) ? join(home, ".local", "state") : "";
  return state === "" ? undefined : join(state, "agent-orchestration", "queue-watch");
}

function canonical(path: string): string {
  const abs = resolve(path);
  const tail: string[] = [];
  let current = abs;
  while (lstatSync(current, { throwIfNoEntry: false }) === undefined) {
    const parent = dirname(current);
    if (parent === current) return abs;
    tail.push(basename(current));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...tail.toReversed());
  } catch {
    return abs;
  }
}

function realUserHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

const POSIX_TEMP_ROOTS: readonly string[] = [
  "/tmp",
  "/var/tmp",
  "/private/tmp",
  "/private/var/folders",
  "/run/agent-test-tmp",
  "/dev/shm",
];
const STATE_CHILDREN: readonly string[] = ["watches", "service.lock", "enabled"];

function forbiddenHostPaths(userHome: string): string[] {
  if (!isAbsolute(userHome)) return [];
  return [
    canonical(join(userHome, ".local", "state", "agent-orchestration", "queue-watch")),
    canonical(join(userHome, ".config", "systemd", "user")),
    canonical(join(userHome, "Library", "LaunchAgents")),
  ];
}

function isWithin(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isWithinOrEqual(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function rawAllowedTempRoots(userHome: string, forbidden: string[]): string[] {
  if (process.platform === "win32") return [resolve(tmpdir())];
  const roots: string[] = [];
  for (const root of POSIX_TEMP_ROOTS) roots.push(root);
  if (process.env["GITHUB_ACTIONS"] === "true") {
    const runnerTemp = process.env["RUNNER_TEMP"] ?? "";
    if (isAbsolute(runnerTemp)) {
      const candidate = canonical(runnerTemp);
      const canonicalHome = isAbsolute(userHome) ? canonical(userHome) : "";
      if (
        candidate !== "/" &&
        candidate !== canonicalHome &&
        !forbidden.some(
          (host) => isWithinOrEqual(host, candidate) || isWithinOrEqual(candidate, host),
        )
      ) {
        roots.push(resolve(runnerTemp));
      }
    }
  }
  return roots;
}

function allowedTempRoots(rawRoots: string[]): string[] {
  const roots: string[] = [];
  for (const root of rawRoots) roots.push(canonical(root));
  return roots;
}

function inTestMode(env: Env): boolean {
  return (env["NODE_TEST_CONTEXT"] ?? "") !== "" || (process.env["NODE_TEST_CONTEXT"] ?? "") !== "";
}

function isUnsafeTarget(target: string, forbidden: string[], roots: string[]): boolean {
  if (forbidden.some((host) => isWithinOrEqual(target, host))) return true;
  return !roots.some((root) => isWithin(target, root));
}

function hasSymlinkEscape(
  path: string,
  forbidden: string[],
  roots: string[],
  rawRoots: string[],
): boolean {
  let current = resolve(path);
  for (;;) {
    const info = lstatSync(current, { throwIfNoEntry: false });
    if (info?.isSymbolicLink() === true) {
      if (!rawRoots.some((raw) => isWithinOrEqual(raw, current))) {
        let resolved: string;
        try {
          resolved = realpathSync(current);
        } catch {
          return true;
        }
        if (isUnsafeTarget(resolved, forbidden, roots)) return true;
      }
    }
    const parent = dirname(current);
    if (parent === current) return false;
    current = parent;
  }
}

function isUnsafePath(
  path: string,
  forbidden: string[],
  roots: string[],
  rawRoots: string[],
): boolean {
  if (isUnsafeTarget(canonical(path), forbidden, roots)) return true;
  return hasSymlinkEscape(path, forbidden, roots, rawRoots);
}

/** @public Used by cli.test.ts. */
export function isBlockedTestPath(
  targetPath: string,
  env: Env = process.env,
  userHome = realUserHome(),
): boolean {
  if (!inTestMode(env)) return false;
  const forbidden = forbiddenHostPaths(userHome);
  const rawRoots = rawAllowedTempRoots(userHome, forbidden);
  return isUnsafePath(targetPath, forbidden, allowedTempRoots(rawRoots), rawRoots);
}

export function assertIsolatedTestPath(
  targetPath: string,
  env: Env = process.env,
  userHome?: string,
): void {
  if (isBlockedTestPath(targetPath, env, userHome)) {
    throw new Error(
      `refusing to access queue-watch path outside a temporary directory under NODE_TEST_CONTEXT (${targetPath}); action: set HOME, XDG_STATE_HOME, and XDG_CONFIG_HOME to directories inside tmpdir() in the test`,
    );
  }
}

/** @public Used by cli.test.ts. */
export function isBlockedTestStateDir(
  dir: string,
  env: Env = process.env,
  userHome = realUserHome(),
): boolean {
  if (!inTestMode(env)) return false;
  const forbidden = forbiddenHostPaths(userHome);
  const rawRoots = rawAllowedTempRoots(userHome, forbidden);
  const roots = allowedTempRoots(rawRoots);
  const target = canonical(dir);
  if (isUnsafePath(dir, forbidden, roots, rawRoots)) return true;
  for (const child of STATE_CHILDREN) {
    const childPath = join(dir, child);
    if (lstatSync(childPath, { throwIfNoEntry: false }) === undefined) continue;
    let childTarget: string;
    try {
      childTarget = realpathSync(childPath);
    } catch {
      return true;
    }
    if (!isWithin(childTarget, target) || isUnsafeTarget(childTarget, forbidden, roots))
      return true;
  }
  return false;
}

export function assertIsolatedTestState(
  dir: string,
  env: Env = process.env,
  userHome?: string,
): void {
  if (isBlockedTestStateDir(dir, env, userHome)) {
    throw new Error(
      "refusing to access queue-watch state outside a temporary directory under NODE_TEST_CONTEXT; action: set HOME or XDG_STATE_HOME to a directory inside tmpdir() in the test",
    );
  }
}
