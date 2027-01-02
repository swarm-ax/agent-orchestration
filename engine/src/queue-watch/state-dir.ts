import { existsSync, realpathSync } from "node:fs";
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

function isWithin(target: string, root: string): boolean {
  const rel = relative(root, target);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

export function isBlockedTestStateDir(
  dir: string,
  env: Env = process.env,
  userHome = realUserHome(),
): boolean {
  const inTest =
    (env["NODE_TEST_CONTEXT"] ?? "") !== "" || (process.env["NODE_TEST_CONTEXT"] ?? "") !== "";
  if (!inTest) return false;
  const target = canonical(dir);
  if (isAbsolute(userHome)) {
    const hostDefault = join(userHome, ".local", "state", "agent-orchestration", "queue-watch");
    if (target === canonical(hostDefault)) return true;
  }
  return !isWithin(target, canonical(tmpdir()));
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
