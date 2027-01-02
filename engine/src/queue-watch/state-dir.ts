import { existsSync, lstatSync, realpathSync } from "node:fs";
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
  const tail: string[] = [];
  let current = resolve(path);
  while (!existsSync(current)) {
    const parent = dirname(current);
    if (parent === current) return resolve(path);
    tail.push(basename(current));
    current = parent;
  }
  try {
    return join(realpathSync(current), ...tail.toReversed());
  } catch {
    return resolve(path);
  }
}

function realUserHome(): string {
  try {
    return userInfo().homedir;
  } catch {
    return homedir();
  }
}

const POSIX_TEMP_ROOTS = [
  "/tmp",
  "/var/tmp",
  "/private/tmp",
  "/private/var/folders",
  "/run/agent-test-tmp",
  "/dev/shm",
] as const;
const STATE_CHILDREN = ["watches", "service.lock", "enabled"] as const;

function allowedTempRoots(env: Env): string[] {
  if (process.platform === "win32") return [canonical(tmpdir())];
  const roots = POSIX_TEMP_ROOTS.map((root) => canonical(root));
  const runnerTemp = env["RUNNER_TEMP"] ?? process.env["RUNNER_TEMP"] ?? "";
  if (isAbsolute(runnerTemp)) roots.push(canonical(runnerTemp));
  return roots;
}

function isWithin(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function isWithinOrEqual(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

function isUnsafeTestTarget(
  target: string,
  hostDefault: string | undefined,
  roots: string[],
): boolean {
  if (hostDefault !== undefined && isWithinOrEqual(target, hostDefault)) return true;
  return !roots.some((root) => isWithin(target, root));
}

export function isBlockedTestStateDir(
  dir: string,
  env: Env = process.env,
  userHome = realUserHome(),
): boolean {
  const inTest =
    (env["NODE_TEST_CONTEXT"] ?? "") !== "" || (process.env["NODE_TEST_CONTEXT"] ?? "") !== "";
  if (!inTest) return false;
  const hostDefault = isAbsolute(userHome)
    ? canonical(join(userHome, ".local", "state", "agent-orchestration", "queue-watch"))
    : undefined;
  const roots = allowedTempRoots(env);
  const target = canonical(dir);
  if (isUnsafeTestTarget(target, hostDefault, roots)) return true;
  for (const child of STATE_CHILDREN) {
    const childPath = join(dir, child);
    if (lstatSync(childPath, { throwIfNoEntry: false }) === undefined) continue;
    const childTarget = canonical(childPath);
    if (!isWithin(childTarget, target) || isUnsafeTestTarget(childTarget, hostDefault, roots))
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
